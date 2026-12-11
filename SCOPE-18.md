# SCOPE-18: name, organisation and password confirmation at sign-up

Owner request (2026-12-11): "add re-enter password … in sign up, with name and name of the org".

## Sign-up form

Fields, in order:

1. **Full name**: required, 1–100 characters.
2. **Work email**: unchanged.
3. **Organisation name**: required in the form, 1–100 characters. Hint: "Your company or team. If a team invited you, you'll join theirs instead."
4. **Password (10+ characters)**: unchanged rules.
5. **Confirm password**: must match. Checked in the browser, with a clear message and nothing sent if it differs.
6. **Invite code**: only while the private beta is on, as today.

## Server

- **Migration `033_signup_profile.sql`:**
  - `users.name`: nullable, 1–100 characters. Accounts created before this change have no name.
  - `users.signup_org_name`: the organisation to create when the email is confirmed, then cleared.
- **`POST /auth/signup`** accepts these optional fields: `name`, `orgName`, `passwordConfirm`. They are optional so existing
  API clients keep working.
  - If `passwordConfirm` is sent and differs from the password, the request fails with 400 `password_mismatch`.
  - Names are trimmed. Control characters and an empty or too-long name are refused with 400 `invalid_name` or
    `invalid_org_name`.
- **No account enumeration:**
  - Signing up with an email that already exists still answers the same 202, as today.
  - The existing account's name is not changed.
- **The organisation is created on email confirmation, not at sign-up.** Unconfirmed sign-ups leave no organisations
  behind. On the first successful `/auth/verify-email`, in one transaction:
  - The stored name is taken and cleared, so the organisation is created at most once.
  - Unless the email has a pending, unexpired invite, the organisation is created with the user as owner. With a pending
    invite, the person accepts the invite instead.
- **`/auth/me`** returns `user.name`. The account menu shows the name above the email, and the avatar uses its initials.

## Tests (`test/signup-profile.test.ts`)

1. **Happy path:** sign up with a name and organisation, then confirm the email. The user has the name, owns exactly one
   organisation with that name, and `/auth/me` returns the name.
2. **Confirmation link used twice:** still exactly one organisation.
3. **Invited email:** no organisation is created, and the invite still works.
4. **Password mismatch:** 400 and no user created.
5. **Bad names:** empty, 101 characters, and control characters are each refused.
6. **Existing email:** 202, and the original name and organisations are unchanged.
7. **Old-style sign-up** (email and password only): still works and creates no organisation.

**Browser check:** the form shows the new fields. A mismatched confirmation shows "Passwords don't match." and sends
nothing.

**Mutation check:**
- skip the "clear the stored name" step
- drop the pending-invite check
- remove the browser-side match check

Each must fail a test.
