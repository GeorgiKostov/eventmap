# Admin authentication

- Admin UI (`/admin/*`, `/api/admin/*`): password login → signed httpOnly session cookie (`lib/admin-auth.js`).
- Services (crawl cron, newsletter scripts): `Authorization: Bearer <ADMIN_TOKEN>` only. `ADMIN_TOKEN` is never accepted in a URL query string.
- The one-click email removal link (`/api/admin/remove?token=`) was retired on 2026-12-09; nothing sent those emails any more.
- If moderation email ever returns, its link must open a confirmation page that submits a single-use POST, never a state-changing GET.
