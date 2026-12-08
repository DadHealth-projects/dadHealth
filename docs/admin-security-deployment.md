# Administrator security deployment

## Required configuration

- ADMIN_SECRET_KEY: strong, randomly generated master credential.
- ADMIN_SESSION_SECRET: independent cryptographically random secret,
  at least 32 UTF-8 bytes.
- Generate both credentials using a secure random generator.
  A minimum of 32 random bytes per credential is recommended.
- Keep both server-side. Never use NEXT_PUBLIC_ prefixes.
- Never commit credentials or include them in logs or support messages.
- Vercel system environment variables must remain available.

## Production topology

Verified on 2026-12-08:

- Production project: dadhealth.
- Production domain: www.dadhealth.co.uk.
- Apex domain redirects to www with HTTP 308.
- Production branch: main.
- Nameservers: ns1.vercel-dns.com and ns2.vercel-dns.com.
- Production CNAME: cname.vercel-dns.com.
- System environment variables enabled.
- No custom firewall configured, as reported by the operator.
- No external reverse proxy identified in the available DNS evidence.
- ADMIN_SESSION_SECRET absent from production configuration.

DNS evidence does not prove runtime header authenticity.

## Deployment prerequisites

Do not push main until explicitly authorised.
Pushing main triggers a production deployment.

1. Complete administrator security regression verification.
2. Confirm the production Supabase project and migration history.
3. Apply and verify the approved migration:
   20261208100000_admin_login_rate_limit.sql.
4. Verify table isolation, RPC privileges and cleanup scheduling.
5. Configure ADMIN_SESSION_SECRET securely in Vercel.
6. Coordinate rotation of the existing master credential because
   the legacy implementation stored it directly in browser cookies.
7. Verify the deployment configuration and obtain release approval.
8. Deploy the reviewed commit and confirm deployment identity.

Credential changes and production migrations require explicit approval.

## Post-deployment verification

Use controlled administrator accounts and synthetic requests.

- Confirm successful login and secure cookie attributes.
- Confirm legacy raw credential cookies are rejected.
- Confirm missing, malformed, tampered and expired sessions are rejected.
- Confirm protected routes reject unauthenticated requests.
- Confirm trusted client-IP handling in the deployed environment.
- Confirm supplied forwarding headers cannot bypass IP restrictions.
- Confirm login rate-limit responses and Retry-After handling.
- Confirm logout removes the browser session.
- Confirm ordinary native subscription authentication is unaffected.

Do not exhaust production rate limits or perform production load tests.
Use an isolated environment for threshold and concurrency testing.
Never log raw client IPs, credentials or session tokens.

## Security behaviour and limitations

- Sessions use HS256 with a domain-separated derived signing key.
- Session lifetime is eight hours, enforced server-side.
- Rotating either credential invalidates existing sessions under
  the updated configuration.
- Individual copied-token revocation on logout is not supported.
- Administrators must sign in again after the signing scheme changes.
- Login limits use fixed 15-minute windows:
  five attempts per IP and 50 globally.
- Shared IP addresses can share a rate-limit bucket.
- Global allowance exhaustion can temporarily prevent valid login.
- IP buckets store HMAC hashes rather than raw IP addresses.
- Stale counters are eligible for bounded hourly cleanup after 24 hours.
- Missing configuration or rate-limit failure prevents login.
- No rate-limit database query is added to ordinary session checks.
- Runtime proxy trust and production integration remain unverified
  until deployment verification is completed.

## Rollback

Do not automatically restore the legacy raw-credential cookie scheme.
Prefer a reviewed forward correction or temporary administrator
access restriction if deployment verification fails.

Any rollback requires explicit approval and security review.
