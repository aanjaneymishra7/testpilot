# Phase 8: billing and plan management (Stripe) — scope, threat model, plan

Status: PART APPROVED 2026-11-23. Build NOW only: (a) the Plan page in the dashboard (plan, limits, this month's usage,
plan history) and (b) the operator support tool (find orgs, set plan by hand, audit log). Payments (Stripe checkout,
portal, webhooks, lifecycle) and usage LIMIT enforcement are deferred to a later phase.

Why: since Phase 4 every org has a plan (free / pro / team), and the plan sets limits (devices, engines). But the only way
to change a plan is a database update. A tiered SaaS needs self-serve upgrades, payment and plan changes that stay in sync.

## 1. What gets built
1. **Plan catalogue in one place**:
   - free / pro / team, monthly and yearly prices, mapped to Stripe Price ids from config
   - limits stay in src/orgs/plans.ts
2. **Checkout**:
   - an org owner picks a plan → a Stripe Checkout Session is created server-side → the owner is redirected to Stripe
   - card data never touches TestPilot (Stripe-hosted page)
3. **Customer portal**: owners manage cards, invoices, cancellation and plan switches in Stripe's hosted billing portal.
4. **Webhooks are the source of truth**:
   - `checkout.session.completed`, `customer.subscription.created/updated/deleted`, `invoice.payment_failed`
   - each event updates the org's plan, status and period end
   - signature checked (Stripe-Signature, HMAC with timestamp tolerance); each event id accepted once
5. **Lifecycle**:
   - trial (optional, config)
   - past_due: a grace period, then pro/team features pause (runs fall back to free limits, data kept)
   - cancel: at period end, back to free
   - downgrade: existing projects over the new limits keep their config, but runs are checked against the new plan
     (Phase 4/5 checks already reject over-plan runs before they start)
6. **Usage limits per plan**:
   - monthly run count and screenshot count, counted per org
   - a soft warning at 80%, a hard stop at 100% with a clear message
   - this adds the monthly allowance left out in Phase 4
7. **Dashboard**:
   - Billing page (owner only): current plan, usage meters, upgrade / manage buttons, invoice link
   - members see the plan, not the billing details
8. **Admin safety valve**: a CLI for operators to set a plan manually (comped accounts, support), recorded in an audit log.

## 2. Safety rules
- Only org owners can start a checkout or open the billing portal.
- The plan changes ONLY from verified Stripe webhooks (or the operator CLI), never from the checkout redirect URL.
- Stripe secret key and webhook secret are read from the environment and never logged or returned.
- Stripe customer ids are tied to one org. A webhook for an unknown customer, or one whose metadata names a different
  org, is ignored and logged.

## 3. Threat model (additions)
- **Forged / replayed webhooks** → signature + 5-minute timestamp tolerance + event-id de-duplication.
- **Out-of-order events** (an old "updated" after "deleted") → apply by the subscription's own state and timestamps,
  never by arrival order.
- **Paying for one org and upgrading another** (tampered client_reference_id / metadata) → the org id lives server-side
  in the checkout session we created; it is cross-checked on the webhook.
- **Open redirect** via success/cancel URLs → built server-side from APP_URL only.
- **Usage counter races** (many runs at once going past the limit) → counted in the same transaction as run creation.

## 4. Build order (test each part as it's built)
1. Plan catalogue + config + migration (subscriptions, usage counters, audit log)
2. Webhook endpoint + state machine (against a local stand-in Stripe)
3. Checkout + billing portal
4. Usage limits (runs / screenshots per month) in run creation
5. Dashboard billing page + operator CLI
6. Full suite, then a break-it round

## 5. Done when
- [ ] Forged / replayed / out-of-order webhooks can't change a plan wrongly
- [ ] Paying for org A can never upgrade org B
- [ ] past_due → grace → free limits; cancel → free at period end; nothing deleted
- [ ] Usage limits hold under concurrent run creation
- [ ] All earlier tests pass; one break-it round with nothing high/critical

## 6. Out of scope (later)
Taxes / VAT invoicing beyond what Stripe Tax does, seat-based pricing, coupons UI, multi-currency, AI change
classification, real-device cloud, native apps.

**Can't be tested here:** real Stripe. Everything runs against a local stand-in Stripe API, and webhooks are signed with
Stripe's documented scheme. A live test needs a Stripe test-mode key on your side.
