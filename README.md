# Integrated Community Safety and Police Complaint Management System

Full-stack web application for managing public police complaints across Sri Lanka, built with React + Vite + Tailwind CSS on the frontend and Express + MongoDB on the backend.

> **Disclaimer:** Academic Project – Developed for Educational Purposes Only.

## Architecture

- **Frontend (`CMPR_System web/`):** React 18, Vite 5, Tailwind CSS, React Router, Lucide icons. Runs two isolated portals in development:
  - **Public Citizen Portal** (`http://localhost:5173/`): Citizen login, registration with live 6-rule strong password validation, verified registration status tracking, and complaint submission/tracking.
  - **Police Staff Portal** (`http://localhost:5174/`): Super Administrator, Police Station Account (with mandatory per-session officer verification), and Police Officer workflows.
- **Backend (`server/`):** Express 4 + official MongoDB driver (`mongodb`).
  - **Password Security (`server/src/passwords.js`):** Server-side PBKDF2-SHA256 hashing and verification (120,000+ iterations, timing-safe comparison). Unified 6-rule strong password policy (8+ characters, uppercase, lowercase, number, special character, no spaces) enforced across all roles, registrations, password changes, and CLI setup.
  - **HttpOnly Cookie Sessions & CSRF Protection (`server/src/auth.js`, `server/src/security.js`):** Portal-scoped `HttpOnly; SameSite=Lax; Path=/api` cookies (`cmpr_public_session`, `cmpr_staff_session`, `Secure` in HTTPS/production) backed by MongoDB TTL `sessions` (storing only SHA-256 token hashes), paired with origin-validated CSRF middleware.
  - **Session Revocation & Live Officer Re-validation:** Admin password resets or account deactivations immediately revoke active user sessions (`revokeUserSessions`). Station sessions re-validate the verified officer against live database state on every request (`validateSessionOfficer`) so deactivated or transferred officers lose access immediately.
  - **Rate Limiting & Enumeration Protection:** Persistent MongoDB-backed `rateLimits` (TTL expiry) on login, password changes, officer verification, registration submissions (recorded before DB duplicate checks with generic conflict responses), and registration status lookups.
  - **Verified Registration Status & Locked Document Uploads:** Registration status lookups (`POST /api/registrations/status`) require either a high-entropy `lookupToken` (stored as a SHA-256 hash) or matching email + NIC/Driving Licence number. Direct `POST /api/documents/:id` is restricted to authenticated Super Administrators; public registration uploads documents atomically inside `POST /api/registrations` with magic-byte validation.
  - **Role-Based Access Control & Strict Station Isolation (`server/src/complaintRules.js`, `server/src/dataGuard.js`):** Server-enforced RBAC on `/api/data`, `/api/complaints`, `/api/audit`, `/api/settings`, `/api/documents`, and `/api/notifications` (fail-closed `stationCode` and `userId` isolation). Evidence downloads serve `Content-Disposition: attachment` with `Content-Security-Policy: default-src 'none'; sandbox`.
  - **Tamper-Evident Audit Log (`server/src/auditLog.js`):** Append-only, SHA-256 hash-chained `auditLogs` collection, verifiable via `GET /api/audit/verify`.
  - **Security Headers & CORS (`server/src/security.js`):** Standard API security headers (`X-Content-Type-Options`, `X-Frame-Options`, `CSP`, `Referrer-Policy`, `HSTS`) and configurable CORS allowlist with credentials support.

## Setup & Run

See [BACKEND\_SETUP.md](https://www.google.com/search?q=BACKEND_SETUP.md) for the step-by-step setup guide.

1. **Create environment files:**
   ```bash
   cp server/.env.example server/.env
   # Optional frontend overrides:
   cp "CMPR_System web/.env.example" "CMPR_System web/.env"
   ```
   Edit `server/.env` with your MongoDB connection string (`MONGODB_URI`), database name (`MONGODB_DB`), `CORS_ORIGINS`, and `PORT`.

2. **Install dependencies:**
   ```bash
   cd server && npm install
   cd "../CMPR_System web" && npm install
   ```

3. **Seed police stations and create the first Super Administrator:**
   ```bash
   cd server
   npm run seed:stations
   npm run create-admin
   ```

4. **Start backend and both portals:**
   ```bash
   cd "CMPR_System web"
   npm run dev:all
   ```

5. **Run server unit & security contract tests:**
   ```bash
   cd server
   npm test
   ```

## Sinhala Interface

Use the **සිංහල / English** button to switch the interface language. Sinhala UI labels are fetched on demand from MyMemory's public translation API for a fixed allowlist of interface strings in `src/lib/uiEnglishText.js` (no personal data or complaint content is sent). If the daily quota is reached or the service is unavailable, text stays in English.

## Project Structure

```text
server/
├── .env.example                 # Environment variable template
├── src/
│   ├── config.js                # Shared config loaded from server/.env
│   ├── passwords.js             # PBKDF2 hashing, verification & unified 6-rule strong password policy
│   ├── security.js              # Security headers, CORS, CSRF, HttpOnly cookies, rate limiter, lookup tokens & magic-byte validation
│   ├── roles.js                 # Role definitions and audit user references
│   ├── officerVerification.js   # Station officer verification & live per-request session re-validation
│   ├── db.js                    # Shared MongoDB connection
│   ├── index.js                 # Express app, CSRF, /api/data lockdown, /api/documents, /api/audit
│   ├── auth.js                  # Cookie login/logout, session revocation, password change, station officer verification
│   ├── adminRoutes.js           # Per-record APIs: settings, station accounts, officers, stations, profile, notifications, registrations
│   ├── complaintRoutes.js       # Role-filtered complaint & sandboxed evidence download/upload endpoints
│   ├── complaintRules.js        # Pure complaint visibility, validation & workflow rules
│   ├── dataGuard.js             # RBAC data scoping, secret stripping, notification isolation, write guards, Account ID generator
│   ├── auditLog.js              # Append-only hash-chained audit log
│   ├── auditDiff.js             # Change diffing for audit entries
│   ├── createAdmin.js           # Interactive CLI to create a Super Administrator (with strong password enforcement)
│   ├── seedStations.js          # CLI to seed Sri Lankan police stations
│   └── migrateDatabase.js       # Database migration & backup utility
└── test/
    ├── rules.test.mjs           # Unit tests for rules, RBAC, cookies, CSRF, notifications, officer re-validation & passwords
    └── security-contracts.test.mjs # Security contract tests across backend routes & frontend auth/API client

CMPR_System web/
├── .env.example                 # Optional Vite proxy & portal port overrides
├── vite.config.js               # Env-driven Vite config + package.json version injection
└── src/
    ├── App.jsx                  # Cookie session restore, role-scoped polling, shell
    ├── lib/                     # Cookie-based API client, constants, helpers, language, registration & password helpers
    ├── components/              # Shared UI primitives, PasswordStrength meter, tables, charts, complaint modals
    └── features/                # Role-specific pages (auth, admin, station, officer, citizen, shared)
```

## Role & Security Rules Enforced on the Server

- **Unauthenticated callers** cannot read `/api/data`, `/api/complaints`, `/api/audit`, `/api/settings`, or `/api/documents/:id`, and cannot upload documents or modify application data.
- **Citizens** see only their own profile, complaints, and notifications, plus active stations.
- **Station accounts** must verify an active officer of the same station before accessing complaints, are re-validated on every request, can assign complaints only to active officers of that station, and receive only their own station's notifications.
- **Officers** see only complaints assigned to them (with complainant name and phone only) and cannot close complaints.
- **Super Administrators** review citizen registrations, manage stations, station accounts, officers, and system settings, and have read-only access to the hash-chained audit log.
