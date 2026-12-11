//! Ko-Rema: an exit-priced lending book on Solana.
//!
//! Collateral is valued by the agent at min(oracle price, real sell quote for that exact size).
//! The program holds collateral and USDC and enforces the limits that do not depend on a price:
//! the agent must co-sign every loan, a loan never exceeds what was asked, the per loan cap and
//! the market exposure cap from the rulebook, available liquidity, and that every agent action
//! is preceded, in the same transaction, by an SPL Memo carrying the agent's decision.
//!
//! The rulebook (Policy) belongs to the admin. The agent key has no write access to it.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::instructions::{
    load_current_index_checked, load_instruction_at_checked,
};
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

declare_id!("6iPADawRVHc4WBofh4hCDxvQXLcACEtbHnubqkFqvR2");

pub const BPS: u64 = 10_000;
pub const SECONDS_PER_YEAR: u64 = 365 * 24 * 60 * 60;
/// Even the best credit opens a loan above this exit health (bps). Mirrors CREDIT_FLOOR_OPENING_HEALTH.
pub const CREDIT_FLOOR_HEALTH_BPS: u64 = 11_800;
pub const MAX_POLICY_TEXT: usize = 2_400;

pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_POLICY: &[u8] = b"policy";
pub const SEED_USDC_VAULT: &[u8] = b"usdc_vault";
pub const SEED_MARKET: &[u8] = b"market";
pub const SEED_COLLATERAL_VAULT: &[u8] = b"collateral_vault";
pub const SEED_LOAN: &[u8] = b"loan";
pub const SEED_BORROWER: &[u8] = b"borrower";

pub const MEMO_PROGRAM_ID: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
pub const MEMO_V1_PROGRAM_ID: Pubkey = pubkey!("Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo");

#[program]
pub mod ko_rema {
    use super::*;

    /// One time setup: config, rulebook and the USDC vault.
    pub fn initialize(ctx: Context<Initialize>, agent: Pubkey, policy: PolicyParams) -> Result<()> {
        policy.validate()?;
        let config = &mut ctx.accounts.config;
        config.admin = ctx.accounts.admin.key();
        config.agent = agent;
        config.usdc_mint = ctx.accounts.usdc_mint.key();
        config.usdc_vault = ctx.accounts.usdc_vault.key();
        config.demo_authority = ctx.accounts.admin.key();
        config.total_lent_usdc = 0;
        config.available_liquidity = 0;
        config.next_loan_id = 1;
        config.bump = ctx.bumps.config;
        config.vault_bump = ctx.bumps.usdc_vault;

        let p = &mut ctx.accounts.policy;
        p.authority = ctx.accounts.admin.key();
        p.apply(&policy);
        p.text = String::new();
        p.updated_at = Clock::get()?.unix_timestamp;
        p.bump = ctx.bumps.policy;
        Ok(())
    }

    pub fn set_agent(ctx: Context<AdminOnly>, agent: Pubkey) -> Result<()> {
        let config = &mut ctx.accounts.config;
        emit!(AgentChanged { previous: config.agent, next: agent });
        config.agent = agent;
        Ok(())
    }

    /// Devnet only: the key the demo server uses for the faucet and the attack replay feed.
    /// It is neither the agent nor the admin, and it cannot approve, pause or change the rulebook.
    pub fn set_demo_authority(ctx: Context<AdminOnly>, demo_authority: Pubkey) -> Result<()> {
        require!(demo_authority != ctx.accounts.config.agent, KoRemaError::AgentCannotOwnPolicy);
        ctx.accounts.config.demo_authority = demo_authority;
        Ok(())
    }

    /// Rulebook numbers. Only the policy authority (the admin), never the agent.
    pub fn update_policy(ctx: Context<UpdatePolicy>, params: PolicyParams) -> Result<()> {
        params.validate()?;
        let p = &mut ctx.accounts.policy;
        p.apply(&params);
        p.updated_at = Clock::get()?.unix_timestamp;
        emit!(PolicyUpdated { authority: p.authority, updated_at: p.updated_at });
        Ok(())
    }

    /// Rulebook text, written in pieces because it is longer than one transaction.
    pub fn set_policy_text(ctx: Context<UpdatePolicy>, text: String, append: bool) -> Result<()> {
        let p = &mut ctx.accounts.policy;
        let next = if append { format!("{}{}", p.text, text) } else { text };
        require!(next.len() <= MAX_POLICY_TEXT, KoRemaError::PolicyTextTooLong);
        p.text = next;
        p.updated_at = Clock::get()?.unix_timestamp;
        Ok(())
    }

    pub fn set_policy_authority(ctx: Context<UpdatePolicy>, authority: Pubkey) -> Result<()> {
        require!(authority != ctx.accounts.config.agent, KoRemaError::AgentCannotOwnPolicy);
        ctx.accounts.policy.authority = authority;
        Ok(())
    }

    pub fn init_market(ctx: Context<InitMarket>, params: MarketParams) -> Result<()> {
        params.validate()?;
        let m = &mut ctx.accounts.market;
        m.mint = ctx.accounts.collateral_mint.key();
        m.decimals = ctx.accounts.collateral_mint.decimals;
        m.collateral_vault = ctx.accounts.collateral_vault.key();
        m.status = MarketStatus::Active as u8;
        m.exposure_usdc = 0;
        m.exposure_cap_usdc = 0;
        m.max_loan_cap_usdc = params.max_loan_cap_usdc;
        m.liquidation_threshold_bps = params.liquidation_threshold_bps;
        m.annual_interest_bps = params.annual_interest_bps;
        m.loans_opened = 0;
        m.bad_debt_usdc = 0;
        m.status_changed_at = Clock::get()?.unix_timestamp;
        m.replay_price_e8 = 0;
        m.replay_set_at = 0;
        m.bump = ctx.bumps.market;
        m.vault_bump = ctx.bumps.collateral_vault;
        Ok(())
    }

    pub fn configure_market(ctx: Context<ConfigureMarket>, params: MarketParams) -> Result<()> {
        params.validate()?;
        let m = &mut ctx.accounts.market;
        m.max_loan_cap_usdc = params.max_loan_cap_usdc;
        m.liquidation_threshold_bps = params.liquidation_threshold_bps;
        m.annual_interest_bps = params.annual_interest_bps;
        Ok(())
    }

    /// Testnet only stand in for the feed Bonzo trusted: the replay writes a fake price here.
    /// The agent reads it only for a few minutes after it is written.
    pub fn set_replay_price(ctx: Context<SetReplayPrice>, price_e8: u64) -> Result<()> {
        let m = &mut ctx.accounts.market;
        m.replay_price_e8 = price_e8;
        m.replay_set_at = Clock::get()?.unix_timestamp;
        Ok(())
    }

    pub fn fund_liquidity(ctx: Context<MoveLiquidity>, amount: u64) -> Result<()> {
        require!(amount > 0, KoRemaError::InvalidAmount);
        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.admin_usdc.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.usdc_vault.to_account_info(),
                    authority: ctx.accounts.admin.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.usdc_mint.decimals,
        )?;
        let config = &mut ctx.accounts.config;
        config.available_liquidity = config.available_liquidity.checked_add(amount).unwrap();
        Ok(())
    }

    pub fn withdraw_liquidity(ctx: Context<MoveLiquidity>, amount: u64) -> Result<()> {
        require!(amount > 0, KoRemaError::InvalidAmount);
        require!(amount <= ctx.accounts.config.available_liquidity, KoRemaError::InsufficientLiquidity);
        let bump = ctx.accounts.config.bump;
        let seeds: &[&[&[u8]]] = &[&[SEED_CONFIG, &[bump]]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.usdc_vault.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.admin_usdc.to_account_info(),
                    authority: ctx.accounts.config.to_account_info(),
                },
                seeds,
            ),
            amount,
            ctx.accounts.usdc_mint.decimals,
        )?;
        ctx.accounts.config.available_liquidity -= amount;
        Ok(())
    }

    /// The borrower deposits collateral and receives USDC in one transaction the agent co-signs.
    /// The agent sizes `approved_usdc`; the program checks it against what can be checked without
    /// a price: the request, the rulebook cap, the market caps and the liquidity.
    pub fn deposit_and_borrow(
        ctx: Context<DepositAndBorrow>,
        collateral_amount: u64,
        requested_usdc: u64,
        approved_usdc: u64,
        exit_value_usdc: u64,
        haircut_bps: u16,
    ) -> Result<()> {
        require_decision_memo(&ctx.accounts.instructions)?;
        let market = &ctx.accounts.market;
        let policy = &ctx.accounts.policy;
        let config = &ctx.accounts.config;
        require!(market.status == MarketStatus::Active as u8, KoRemaError::MarketPaused);
        require!(collateral_amount > 0 && requested_usdc > 0 && approved_usdc > 0, KoRemaError::InvalidAmount);
        require!(approved_usdc <= requested_usdc, KoRemaError::ExceedsRequest);
        require!(approved_usdc <= policy.per_loan_cap_usdc, KoRemaError::ExceedsPerLoanCap);
        require!(
            market.max_loan_cap_usdc == 0 || approved_usdc <= market.max_loan_cap_usdc,
            KoRemaError::ExceedsMarketCap
        );
        require!(
            market.exposure_cap_usdc == 0
                || market.exposure_usdc.checked_add(approved_usdc).unwrap() <= market.exposure_cap_usdc,
            KoRemaError::ExceedsExposureCap
        );
        require!(approved_usdc <= config.available_liquidity, KoRemaError::InsufficientLiquidity);
        // Hard floor on opening health from the agent's own exit value: exit x LT / debt >= 1.18.
        require!(
            (approved_usdc as u128) * (CREDIT_FLOOR_HEALTH_BPS as u128)
                <= (exit_value_usdc as u128) * (market.liquidation_threshold_bps as u128),
            KoRemaError::OpeningHealthTooLow
        );
        require!(ctx.accounts.loan.status != LoanStatus::Active as u8, KoRemaError::LoanAlreadyOpen);

        // Collateral in.
        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.borrower_collateral.to_account_info(),
                    mint: ctx.accounts.collateral_mint.to_account_info(),
                    to: ctx.accounts.collateral_vault.to_account_info(),
                    authority: ctx.accounts.borrower.to_account_info(),
                },
            ),
            collateral_amount,
            ctx.accounts.collateral_mint.decimals,
        )?;

        // USDC out.
        let bump = config.bump;
        let seeds: &[&[&[u8]]] = &[&[SEED_CONFIG, &[bump]]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.usdc_vault.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.borrower_usdc.to_account_info(),
                    authority: ctx.accounts.config.to_account_info(),
                },
                seeds,
            ),
            approved_usdc,
            ctx.accounts.usdc_mint.decimals,
        )?;

        let now = Clock::get()?.unix_timestamp;
        let config = &mut ctx.accounts.config;
        let loan_id = config.next_loan_id;
        config.next_loan_id += 1;
        config.available_liquidity -= approved_usdc;
        config.total_lent_usdc = config.total_lent_usdc.checked_add(approved_usdc).unwrap();

        let market = &mut ctx.accounts.market;
        market.exposure_usdc = market.exposure_usdc.checked_add(approved_usdc).unwrap();
        market.loans_opened += 1;

        let loan = &mut ctx.accounts.loan;
        loan.loan_id = loan_id;
        loan.borrower = ctx.accounts.borrower.key();
        loan.market = market.key();
        loan.collateral_amount = collateral_amount;
        loan.requested_usdc = requested_usdc;
        loan.principal_usdc = approved_usdc;
        loan.exit_value_at_open_usdc = exit_value_usdc;
        loan.haircut_bps = haircut_bps;
        loan.health_bps = health_bps(exit_value_usdc, market.liquidation_threshold_bps, approved_usdc);
        loan.opened_at = now;
        loan.accrues_from = now;
        loan.closed_at = 0;
        loan.recovered_usdc = 0;
        loan.status = LoanStatus::Active as u8;
        loan.bump = ctx.bumps.loan;

        let credit = &mut ctx.accounts.credit;
        if credit.wallet == Pubkey::default() {
            credit.wallet = ctx.accounts.borrower.key();
            credit.tier = CreditTier::New as u8;
            credit.bump = ctx.bumps.credit;
        }
        credit.last_loan_id = loan_id;
        credit.updated_at = now;

        emit!(LoanOpened {
            loan_id,
            borrower: loan.borrower,
            market: loan.market,
            collateral_amount,
            requested_usdc,
            approved_usdc,
            exit_value_usdc,
        });
        Ok(())
    }

    /// The borrower repays principal and interest and gets all collateral back.
    pub fn repay(ctx: Context<Repay>) -> Result<()> {
        let loan = &ctx.accounts.loan;
        require!(loan.status == LoanStatus::Active as u8, KoRemaError::InvalidLoanStatus);
        let now = Clock::get()?.unix_timestamp;
        let (principal, interest, total) =
            total_debt(loan, ctx.accounts.market.annual_interest_bps, now);
        let collateral = loan.collateral_amount;

        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.borrower_usdc.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.usdc_vault.to_account_info(),
                    authority: ctx.accounts.borrower.to_account_info(),
                },
            ),
            total,
            ctx.accounts.usdc_mint.decimals,
        )?;
        let bump = ctx.accounts.config.bump;
        let seeds: &[&[&[u8]]] = &[&[SEED_CONFIG, &[bump]]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.collateral_vault.to_account_info(),
                    mint: ctx.accounts.collateral_mint.to_account_info(),
                    to: ctx.accounts.borrower_collateral.to_account_info(),
                    authority: ctx.accounts.config.to_account_info(),
                },
                seeds,
            ),
            collateral,
            ctx.accounts.collateral_mint.decimals,
        )?;

        let config = &mut ctx.accounts.config;
        config.available_liquidity = config.available_liquidity.checked_add(total).unwrap();
        config.total_lent_usdc = config.total_lent_usdc.saturating_sub(principal);
        let market = &mut ctx.accounts.market;
        market.exposure_usdc = market.exposure_usdc.saturating_sub(principal);

        let loan = &mut ctx.accounts.loan;
        loan.status = LoanStatus::Repaid as u8;
        loan.collateral_amount = 0;
        loan.principal_usdc = 0;
        loan.closed_at = now;

        let credit = &mut ctx.accounts.credit;
        credit.loans_repaid += 1;
        credit.push_outcome(OUTCOME_REPAID);
        credit.updated_at = now;

        emit!(LoanRepaid { loan_id: loan.loan_id, borrower: loan.borrower, principal, interest, collateral_returned: collateral });
        Ok(())
    }

    /// The agent sells part of the collateral early to pull the loan back to health. The loan stays
    /// open. On devnet the agent itself fills the sale at the live mainnet Jupiter quote for this
    /// exact chunk (`usdc_out`), paying USDC in and taking the collateral out.
    pub fn partial_unwind(
        ctx: Context<AgentSell>,
        collateral_chunk: u64,
        usdc_out: u64,
        min_usdc_out: u64,
        health_bps_after: u16,
    ) -> Result<()> {
        require_decision_memo(&ctx.accounts.instructions)?;
        let loan = &ctx.accounts.loan;
        require!(loan.status == LoanStatus::Active as u8, KoRemaError::InvalidLoanStatus);
        require!(collateral_chunk > 0 && collateral_chunk < loan.collateral_amount, KoRemaError::InvalidAmount);
        let now = Clock::get()?.unix_timestamp;
        let (_, _, total) = total_debt(loan, ctx.accounts.market.annual_interest_bps, now);
        require!(usdc_out < total, KoRemaError::UnwindWouldClose);
        let out = sell_chunk(&ctx, collateral_chunk, usdc_out, min_usdc_out)?;
        settle_partial(ctx, collateral_chunk, out, total, now, health_bps_after, true)
    }

    /// The agent liquidates a chunk. When the debt is covered, the loan closes and the surplus USDC
    /// and leftover collateral go back to the borrower. Same devnet fill model as partial_unwind.
    pub fn liquidate(
        ctx: Context<AgentSell>,
        collateral_chunk: u64,
        usdc_out: u64,
        min_usdc_out: u64,
        health_bps_after: u16,
    ) -> Result<()> {
        require_decision_memo(&ctx.accounts.instructions)?;
        let loan = &ctx.accounts.loan;
        require!(loan.status == LoanStatus::Active as u8, KoRemaError::InvalidLoanStatus);
        require!(collateral_chunk > 0 && collateral_chunk <= loan.collateral_amount, KoRemaError::InvalidAmount);
        let now = Clock::get()?.unix_timestamp;
        let (principal, _, total) = total_debt(loan, ctx.accounts.market.annual_interest_bps, now);
        let out = sell_chunk(&ctx, collateral_chunk, usdc_out, min_usdc_out)?;
        let remaining_collateral = loan.collateral_amount - collateral_chunk;

        if out < total && remaining_collateral > 0 {
            return settle_partial(ctx, collateral_chunk, out, total, now, health_bps_after, false);
        }

        // Closes: either the debt is covered or the collateral ran out.
        let bump = ctx.accounts.config.bump;
        let seeds: &[&[&[u8]]] = &[&[SEED_CONFIG, &[bump]]];
        let excess = out.saturating_sub(total);
        if excess > 0 {
            token::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    TransferChecked {
                        from: ctx.accounts.usdc_vault.to_account_info(),
                        mint: ctx.accounts.usdc_mint.to_account_info(),
                        to: ctx.accounts.borrower_usdc.to_account_info(),
                        authority: ctx.accounts.config.to_account_info(),
                    },
                    seeds,
                ),
                excess,
                ctx.accounts.usdc_mint.decimals,
            )?;
        }
        if remaining_collateral > 0 {
            token::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    TransferChecked {
                        from: ctx.accounts.collateral_vault.to_account_info(),
                        mint: ctx.accounts.collateral_mint.to_account_info(),
                        to: ctx.accounts.borrower_collateral.to_account_info(),
                        authority: ctx.accounts.config.to_account_info(),
                    },
                    seeds,
                ),
                remaining_collateral,
                ctx.accounts.collateral_mint.decimals,
            )?;
        }

        let config = &mut ctx.accounts.config;
        config.available_liquidity = config.available_liquidity.checked_add(out.min(total)).unwrap();
        config.total_lent_usdc = config.total_lent_usdc.saturating_sub(principal);
        let market = &mut ctx.accounts.market;
        market.exposure_usdc = market.exposure_usdc.saturating_sub(principal);
        market.bad_debt_usdc = market.bad_debt_usdc.checked_add(total.saturating_sub(out)).unwrap();

        let loan = &mut ctx.accounts.loan;
        loan.recovered_usdc = loan.recovered_usdc.checked_add(out).unwrap();
        loan.collateral_amount = 0;
        loan.principal_usdc = 0;
        loan.status = LoanStatus::Liquidated as u8;
        loan.closed_at = now;
        loan.health_bps = 0;

        let credit = &mut ctx.accounts.credit;
        credit.loans_liquidated += 1;
        credit.push_outcome(OUTCOME_LIQUIDATED);
        credit.updated_at = now;

        emit!(LoanLiquidated {
            loan_id: loan.loan_id,
            collateral_sold: collateral_chunk,
            usdc_recovered: out,
            remaining_debt_usdc: total.saturating_sub(out),
            remaining_collateral: 0,
            closed: true,
        });
        Ok(())
    }

    /// Circuit breaker. The agent or the admin, always with a decision memo first.
    pub fn pause_market(ctx: Context<SetMarketStatus>) -> Result<()> {
        require_decision_memo(&ctx.accounts.instructions)?;
        let m = &mut ctx.accounts.market;
        m.status = MarketStatus::Paused as u8;
        m.status_changed_at = Clock::get()?.unix_timestamp;
        emit!(MarketStatusChanged { market: m.key(), paused: true });
        Ok(())
    }

    pub fn unpause_market(ctx: Context<SetMarketStatus>) -> Result<()> {
        require_decision_memo(&ctx.accounts.instructions)?;
        let m = &mut ctx.accounts.market;
        m.status = MarketStatus::Active as u8;
        m.status_changed_at = Clock::get()?.unix_timestamp;
        emit!(MarketStatusChanged { market: m.key(), paused: false });
        Ok(())
    }

    /// The agent keeps total lending in a market under the rulebook share of the live cost to fake
    /// its price. 0 means no cap set yet.
    pub fn set_exposure_cap(ctx: Context<SetMarketStatus>, cap_usdc: u64) -> Result<()> {
        require_decision_memo(&ctx.accounts.instructions)?;
        ctx.accounts.market.exposure_cap_usdc = cap_usdc;
        Ok(())
    }

    /// The agent writes the borrower's credit tier. The repaid and liquidated counts are written by
    /// the program itself on repay and liquidate, so the agent cannot invent a history.
    pub fn update_credit_tier(ctx: Context<UpdateCredit>, tier: u8) -> Result<()> {
        require_decision_memo(&ctx.accounts.instructions)?;
        require!(tier <= CreditTier::Impaired as u8, KoRemaError::InvalidTier);
        let c = &mut ctx.accounts.credit;
        c.tier = tier;
        c.updated_at = Clock::get()?.unix_timestamp;
        Ok(())
    }
}

// -------------------------------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------------------------------

/// The instruction right before this one must be an SPL Memo (the agent's decision, written first).
fn require_decision_memo(instructions: &AccountInfo) -> Result<()> {
    let current = load_current_index_checked(instructions)? as usize;
    require!(current > 0, KoRemaError::MissingDecisionMemo);
    let prev = load_instruction_at_checked(current - 1, instructions)?;
    require!(
        (prev.program_id == MEMO_PROGRAM_ID || prev.program_id == MEMO_V1_PROGRAM_ID)
            && !prev.data.is_empty(),
        KoRemaError::MissingDecisionMemo
    );
    Ok(())
}

fn health_bps(exit_value: u64, lt_bps: u16, debt: u64) -> u16 {
    if debt == 0 {
        return u16::MAX;
    }
    let h = (exit_value as u128) * (lt_bps as u128) / (debt as u128);
    h.min(u16::MAX as u128) as u16
}

fn total_debt(loan: &Loan, annual_interest_bps: u16, now: i64) -> (u64, u64, u64) {
    let principal = loan.principal_usdc;
    let elapsed = now.saturating_sub(loan.accrues_from).max(0) as u128;
    let interest = (principal as u128) * (annual_interest_bps as u128) * elapsed
        / ((BPS as u128) * (SECONDS_PER_YEAR as u128));
    let interest = interest as u64;
    (principal, interest, principal + interest)
}

/// Collateral chunk out of the vault to the filler, USDC from the filler into the USDC vault.
fn sell_chunk(ctx: &Context<AgentSell>, chunk: u64, usdc_out: u64, min_usdc_out: u64) -> Result<u64> {
    require!(usdc_out >= min_usdc_out && usdc_out > 0, KoRemaError::SlippageExceeded);
    let bump = ctx.accounts.config.bump;
    let seeds: &[&[&[u8]]] = &[&[SEED_CONFIG, &[bump]]];
    token::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked {
                from: ctx.accounts.collateral_vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.filler_collateral.to_account_info(),
                authority: ctx.accounts.config.to_account_info(),
            },
            seeds,
        ),
        chunk,
        ctx.accounts.collateral_mint.decimals,
    )?;
    token::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked {
                from: ctx.accounts.filler_usdc.to_account_info(),
                mint: ctx.accounts.usdc_mint.to_account_info(),
                to: ctx.accounts.usdc_vault.to_account_info(),
                authority: ctx.accounts.agent.to_account_info(),
            },
        ),
        usdc_out,
        ctx.accounts.usdc_mint.decimals,
    )?;
    Ok(usdc_out)
}

/// A chunk that leaves the loan open: the recovered USDC pays down the debt, which is rebased.
fn settle_partial(
    ctx: Context<AgentSell>,
    chunk: u64,
    out: u64,
    total: u64,
    now: i64,
    health_bps_after: u16,
    unwind: bool,
) -> Result<()> {
    let principal_before = ctx.accounts.loan.principal_usdc;
    let reduction = out.min(principal_before);
    let config = &mut ctx.accounts.config;
    config.available_liquidity = config.available_liquidity.checked_add(out).unwrap();
    config.total_lent_usdc = config.total_lent_usdc.saturating_sub(reduction);
    let market = &mut ctx.accounts.market;
    market.exposure_usdc = market.exposure_usdc.saturating_sub(reduction);

    let loan = &mut ctx.accounts.loan;
    loan.collateral_amount -= chunk;
    loan.principal_usdc = total - out;
    loan.accrues_from = now;
    loan.recovered_usdc = loan.recovered_usdc.checked_add(out).unwrap();
    loan.health_bps = health_bps_after;

    if unwind {
        emit!(LoanUnwound {
            loan_id: loan.loan_id,
            collateral_sold: chunk,
            usdc_recovered: out,
            remaining_debt_usdc: loan.principal_usdc,
            remaining_collateral: loan.collateral_amount,
        });
    } else {
        emit!(LoanLiquidated {
            loan_id: loan.loan_id,
            collateral_sold: chunk,
            usdc_recovered: out,
            remaining_debt_usdc: loan.principal_usdc,
            remaining_collateral: loan.collateral_amount,
            closed: false,
        });
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// State
// -------------------------------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub agent: Pubkey,
    pub usdc_mint: Pubkey,
    pub usdc_vault: Pubkey,
    /// Devnet demo key: faucet and attack replay feed only.
    pub demo_authority: Pubkey,
    pub total_lent_usdc: u64,
    pub available_liquidity: u64,
    pub next_loan_id: u64,
    pub bump: u8,
    pub vault_bump: u8,
}

/// The rulebook. `authority` is the admin wallet; the agent key can read it, never write it.
#[account]
#[derive(InitSpace)]
pub struct Policy {
    pub authority: Pubkey,
    pub max_divergence_bps: u16,
    pub max_slippage_bps: u16,
    pub base_ltv_bps: u16,
    pub min_ltv_bps: u16,
    pub min_opening_health_bps: u16,
    pub max_hold_minutes: u16,
    pub hold_min_cex_health_bps: u16,
    pub attack_cost_safety_bps: u16,
    pub per_loan_cap_usdc: u64,
    pub updated_at: i64,
    pub bump: u8,
    #[max_len(MAX_POLICY_TEXT)]
    pub text: String,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct PolicyParams {
    pub max_divergence_bps: u16,
    pub max_slippage_bps: u16,
    pub base_ltv_bps: u16,
    pub min_ltv_bps: u16,
    pub min_opening_health_bps: u16,
    pub max_hold_minutes: u16,
    pub hold_min_cex_health_bps: u16,
    pub attack_cost_safety_bps: u16,
    pub per_loan_cap_usdc: u64,
}

impl PolicyParams {
    fn validate(&self) -> Result<()> {
        require!(
            self.max_divergence_bps > 0
                && self.max_divergence_bps <= BPS as u16
                && self.max_slippage_bps <= BPS as u16
                && self.min_ltv_bps <= self.base_ltv_bps
                && self.base_ltv_bps <= BPS as u16
                && self.min_opening_health_bps >= BPS as u16
                && self.attack_cost_safety_bps <= BPS as u16,
            KoRemaError::InvalidPolicy
        );
        Ok(())
    }
}

impl Policy {
    fn apply(&mut self, p: &PolicyParams) {
        self.max_divergence_bps = p.max_divergence_bps;
        self.max_slippage_bps = p.max_slippage_bps;
        self.base_ltv_bps = p.base_ltv_bps;
        self.min_ltv_bps = p.min_ltv_bps;
        self.min_opening_health_bps = p.min_opening_health_bps;
        self.max_hold_minutes = p.max_hold_minutes;
        self.hold_min_cex_health_bps = p.hold_min_cex_health_bps;
        self.attack_cost_safety_bps = p.attack_cost_safety_bps;
        self.per_loan_cap_usdc = p.per_loan_cap_usdc;
    }
}

#[repr(u8)]
pub enum MarketStatus {
    Active = 0,
    Paused = 1,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub mint: Pubkey,
    pub decimals: u8,
    pub collateral_vault: Pubkey,
    pub status: u8,
    /// Principal open in this market right now.
    pub exposure_usdc: u64,
    /// Set by the agent from the live cost to fake the price; 0 = not set.
    pub exposure_cap_usdc: u64,
    pub max_loan_cap_usdc: u64,
    pub liquidation_threshold_bps: u16,
    pub annual_interest_bps: u16,
    pub loans_opened: u64,
    /// Debt left unpaid when a liquidation ran out of collateral (USDC base units).
    pub bad_debt_usdc: u64,
    pub status_changed_at: i64,
    /// Devnet replay only: the fake feed price (USD x 1e8) and when it was written.
    pub replay_price_e8: u64,
    pub replay_set_at: i64,
    pub bump: u8,
    pub vault_bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct MarketParams {
    pub max_loan_cap_usdc: u64,
    pub liquidation_threshold_bps: u16,
    pub annual_interest_bps: u16,
}

impl MarketParams {
    fn validate(&self) -> Result<()> {
        require!(
            self.liquidation_threshold_bps > 0 && self.liquidation_threshold_bps as u64 <= BPS,
            KoRemaError::InvalidAmount
        );
        Ok(())
    }
}

#[repr(u8)]
pub enum LoanStatus {
    None = 0,
    Active = 1,
    Repaid = 2,
    Liquidated = 3,
}

/// One per borrower and market. Reused once the previous loan is closed.
#[account]
#[derive(InitSpace)]
pub struct Loan {
    pub loan_id: u64,
    pub borrower: Pubkey,
    pub market: Pubkey,
    pub collateral_amount: u64,
    pub requested_usdc: u64,
    pub principal_usdc: u64,
    pub exit_value_at_open_usdc: u64,
    pub haircut_bps: u16,
    /// Exit health in bps, written at open and by the agent after each sale.
    pub health_bps: u16,
    pub opened_at: i64,
    pub accrues_from: i64,
    pub closed_at: i64,
    pub recovered_usdc: u64,
    pub status: u8,
    pub bump: u8,
}

#[repr(u8)]
pub enum CreditTier {
    New = 0,
    Good = 1,
    Strong = 2,
    Impaired = 3,
}

pub const OUTCOME_REPAID: u8 = 1;
pub const OUTCOME_LIQUIDATED: u8 = 2;

/// A borrower's credit. Seeded by the wallet, so it cannot be transferred or repointed.
#[account]
#[derive(InitSpace)]
pub struct BorrowerCredit {
    pub wallet: Pubkey,
    pub tier: u8,
    pub loans_repaid: u32,
    pub loans_liquidated: u32,
    /// Last 3 closed outcomes, oldest first (1 = repaid, 2 = liquidated, 0 = empty).
    pub recent: [u8; 3],
    pub last_loan_id: u64,
    pub updated_at: i64,
    pub bump: u8,
}

impl BorrowerCredit {
    fn push_outcome(&mut self, outcome: u8) {
        self.recent = [self.recent[1], self.recent[2], outcome];
    }
}

// -------------------------------------------------------------------------------------------------
// Accounts
// -------------------------------------------------------------------------------------------------

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [SEED_CONFIG], bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = admin, space = 8 + Policy::INIT_SPACE, seeds = [SEED_POLICY], bump)]
    pub policy: Box<Account<'info, Policy>>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(
        init,
        payer = admin,
        seeds = [SEED_USDC_VAULT],
        bump,
        token::mint = usdc_mint,
        token::authority = config,
    )]
    pub usdc_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = admin @ KoRemaError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
}

#[derive(Accounts)]
pub struct UpdatePolicy<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_POLICY], bump = policy.bump, has_one = authority @ KoRemaError::Unauthorized)]
    pub policy: Box<Account<'info, Policy>>,
}

#[derive(Accounts)]
pub struct InitMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, has_one = admin @ KoRemaError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(
        init,
        payer = admin,
        space = 8 + Market::INIT_SPACE,
        seeds = [SEED_MARKET, collateral_mint.key().as_ref()],
        bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        init,
        payer = admin,
        seeds = [SEED_COLLATERAL_VAULT, market.key().as_ref()],
        bump,
        token::mint = collateral_mint,
        token::authority = config,
    )]
    pub collateral_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ConfigureMarket<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, has_one = admin @ KoRemaError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, market.mint.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
}

#[derive(Accounts)]
pub struct SetReplayPrice<'info> {
    pub signer: Signer<'info>,
    #[account(
        seeds = [SEED_CONFIG],
        bump = config.bump,
        constraint = signer.key() == config.admin || signer.key() == config.demo_authority @ KoRemaError::Unauthorized
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, market.mint.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
}

#[derive(Accounts)]
pub struct MoveLiquidity<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = admin @ KoRemaError::Unauthorized, has_one = usdc_mint, has_one = usdc_vault)]
    pub config: Box<Account<'info, Config>>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub usdc_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint)]
    pub admin_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct DepositAndBorrow<'info> {
    #[account(mut)]
    pub borrower: Signer<'info>,
    /// The agent co-signs the size it approved.
    pub agent: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = agent @ KoRemaError::Unauthorized, has_one = usdc_mint, has_one = usdc_vault)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [SEED_POLICY], bump = policy.bump)]
    pub policy: Box<Account<'info, Policy>>,
    #[account(mut, seeds = [SEED_MARKET, collateral_mint.key().as_ref()], bump = market.bump, has_one = collateral_vault)]
    pub market: Box<Account<'info, Market>>,
    #[account(
        init_if_needed,
        payer = borrower,
        space = 8 + Loan::INIT_SPACE,
        seeds = [SEED_LOAN, market.key().as_ref(), borrower.key().as_ref()],
        bump
    )]
    pub loan: Box<Account<'info, Loan>>,
    #[account(
        init_if_needed,
        payer = borrower,
        space = 8 + BorrowerCredit::INIT_SPACE,
        seeds = [SEED_BORROWER, borrower.key().as_ref()],
        bump
    )]
    pub credit: Box<Account<'info, BorrowerCredit>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub collateral_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub usdc_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint, token::authority = borrower)]
    pub borrower_collateral: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = borrower)]
    pub borrower_usdc: Box<Account<'info, TokenAccount>>,
    /// CHECK: the instructions sysvar, read to find the decision memo.
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Repay<'info> {
    pub borrower: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = usdc_mint, has_one = usdc_vault)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, collateral_mint.key().as_ref()], bump = market.bump, has_one = collateral_vault)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_LOAN, market.key().as_ref(), borrower.key().as_ref()], bump = loan.bump, has_one = borrower @ KoRemaError::Unauthorized)]
    pub loan: Box<Account<'info, Loan>>,
    #[account(mut, seeds = [SEED_BORROWER, borrower.key().as_ref()], bump = credit.bump)]
    pub credit: Box<Account<'info, BorrowerCredit>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub collateral_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub usdc_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint, token::authority = borrower)]
    pub borrower_collateral: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = borrower)]
    pub borrower_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct AgentSell<'info> {
    pub agent: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = agent @ KoRemaError::Unauthorized, has_one = usdc_mint, has_one = usdc_vault)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, collateral_mint.key().as_ref()], bump = market.bump, has_one = collateral_vault)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_LOAN, market.key().as_ref(), loan.borrower.as_ref()], bump = loan.bump)]
    pub loan: Box<Account<'info, Loan>>,
    #[account(mut, seeds = [SEED_BORROWER, loan.borrower.as_ref()], bump = credit.bump)]
    pub credit: Box<Account<'info, BorrowerCredit>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub collateral_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub usdc_vault: Box<Account<'info, TokenAccount>>,
    /// The filler (the agent on devnet) receives the collateral chunk.
    #[account(mut, token::mint = collateral_mint, token::authority = agent)]
    pub filler_collateral: Box<Account<'info, TokenAccount>>,
    /// ...and pays the quoted USDC.
    #[account(mut, token::mint = usdc_mint, token::authority = agent)]
    pub filler_usdc: Box<Account<'info, TokenAccount>>,
    /// Surplus goes back to the borrower when a liquidation closes the loan.
    #[account(mut, token::mint = collateral_mint, token::authority = loan.borrower)]
    pub borrower_collateral: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = loan.borrower)]
    pub borrower_usdc: Box<Account<'info, TokenAccount>>,
    /// CHECK: the instructions sysvar, read to find the decision memo.
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SetMarketStatus<'info> {
    pub signer: Signer<'info>,
    #[account(
        seeds = [SEED_CONFIG],
        bump = config.bump,
        constraint = signer.key() == config.agent || signer.key() == config.admin @ KoRemaError::Unauthorized
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, market.mint.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    /// CHECK: the instructions sysvar, read to find the decision memo.
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct UpdateCredit<'info> {
    pub agent: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, has_one = agent @ KoRemaError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_BORROWER, credit.wallet.as_ref()], bump = credit.bump)]
    pub credit: Box<Account<'info, BorrowerCredit>>,
    /// CHECK: the instructions sysvar, read to find the decision memo.
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
}

// -------------------------------------------------------------------------------------------------
// Events and errors
// -------------------------------------------------------------------------------------------------

#[event]
pub struct AgentChanged {
    pub previous: Pubkey,
    pub next: Pubkey,
}

#[event]
pub struct PolicyUpdated {
    pub authority: Pubkey,
    pub updated_at: i64,
}

#[event]
pub struct LoanOpened {
    pub loan_id: u64,
    pub borrower: Pubkey,
    pub market: Pubkey,
    pub collateral_amount: u64,
    pub requested_usdc: u64,
    pub approved_usdc: u64,
    pub exit_value_usdc: u64,
}

#[event]
pub struct LoanRepaid {
    pub loan_id: u64,
    pub borrower: Pubkey,
    pub principal: u64,
    pub interest: u64,
    pub collateral_returned: u64,
}

#[event]
pub struct LoanUnwound {
    pub loan_id: u64,
    pub collateral_sold: u64,
    pub usdc_recovered: u64,
    pub remaining_debt_usdc: u64,
    pub remaining_collateral: u64,
}

#[event]
pub struct LoanLiquidated {
    pub loan_id: u64,
    pub collateral_sold: u64,
    pub usdc_recovered: u64,
    pub remaining_debt_usdc: u64,
    pub remaining_collateral: u64,
    pub closed: bool,
}

#[event]
pub struct MarketStatusChanged {
    pub market: Pubkey,
    pub paused: bool,
}

#[error_code]
pub enum KoRemaError {
    #[msg("Signer is not allowed to do this")]
    Unauthorized,
    #[msg("Amount must be above zero and within the loan")]
    InvalidAmount,
    #[msg("Market is paused")]
    MarketPaused,
    #[msg("Approved amount is more than the borrower asked for")]
    ExceedsRequest,
    #[msg("Approved amount is above the rulebook's per loan cap")]
    ExceedsPerLoanCap,
    #[msg("Approved amount is above the market's per loan cap")]
    ExceedsMarketCap,
    #[msg("Market exposure would go above the cost-to-manipulate cap")]
    ExceedsExposureCap,
    #[msg("Not enough USDC in the pool")]
    InsufficientLiquidity,
    #[msg("Loan would open below the minimum exit health")]
    OpeningHealthTooLow,
    #[msg("This borrower already has an open loan in this market")]
    LoanAlreadyOpen,
    #[msg("Loan is not in a state that allows this")]
    InvalidLoanStatus,
    #[msg("Sale filled below the minimum USDC out")]
    SlippageExceeded,
    #[msg("A partial unwind cannot close the loan; use liquidate")]
    UnwindWouldClose,
    #[msg("Agent actions must follow an SPL Memo with the decision in the same transaction")]
    MissingDecisionMemo,
    #[msg("Rulebook values are out of range")]
    InvalidPolicy,
    #[msg("Rulebook text is too long")]
    PolicyTextTooLong,
    #[msg("The agent key cannot own the rulebook")]
    AgentCannotOwnPolicy,
    #[msg("Unknown credit tier")]
    InvalidTier,
}
