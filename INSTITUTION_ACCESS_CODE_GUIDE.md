# INSTITUTION ACCESS CODE GUIDE
## Where Is My Bus SaaS Platform

---

## 1. What Is the Institution Access Code?

The **Institution Access Code** is a high-entropy, cryptographically hashed gateway identifier that determines which educational institution a student, teacher, parent, driver, or campus administrator is connecting to.

> [!IMPORTANT]
> **Key Security Distinction:**
> Both the **WIMB Institution Access Code** (`WIMB-...`) and the **8–10 Digit Institutional PIN** only identify your educational institution and issue a signed `institutionToken` context — **they never grant Admin or Driver privileges**. Every user must still authenticate with their role-specific account credentials. Institutional PINs, Admin credentials, and Driver credentials are maintained separately (`institution_pins`, `admins`, and `drivers` tables).

---

## 2. Access Code & Institutional PIN Formats

All WIMB Access Codes use **128 bits (`16 bytes`)** of CSPRNG entropy rendered as 8 blocks of 4 hexadecimal characters:
```
WIMB-<INSTITUTION_PREFIX>-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX
```

### Example:
- `WIMB-PCE-74BE-3BE7-EC6D-FEFA-5C10-685F-3ED6-C7BB` (Providence College of Engineering)

### Institutional PIN Characteristics:
- Separate 8 to 10 digit numeric credential (`^\d{8,10}$`) per institution stored in `public.institution_pins`.
- Uniqueness across all institutions enforced in PostgreSQL via a keyed HMAC-SHA-256 blind index (`pin_lookup_hash UNIQUE`), verified with `bcrypt` (`pin_bcrypt_hash`).
- Managed by **Super Admins** (any institution) or **Institutional Admins** (own institution only).

---

## 3. Cryptographic Hashing & Zero-Plaintext Rule

Plaintext access codes are **never stored** in the database, backend source files, logs, or browser storage.

When an access code is generated:
1. The plaintext is returned **only once** to the developer or authorized campus administrator.
2. The backend computes an HMAC-SHA-256 digest using a server-side keyed secret (`INSTITUTION_CODE_HMAC_KEY`).
3. Only the 64-character hexadecimal hash is written to PostgreSQL:
   ```sql
   INSERT INTO public.institution_access_codes (institution_id, code_hash, hash_key_version, status)
   VALUES ('e1d4b680-1a2c-4f8a-9e3b-5a7c2d1e0f9b', 'e9d6724c6151c3dea11489a1772c543292c5424081e5b2b9b0898c626fe27f7e', 'v1', 'active');
   ```
4. Even if database tables were exported or leaked, attacker cannot reverse or derive the plaintext access code without the server secret.

---

## 4. Resolution Workflow

```mermaid
sequenceDiagram
    autonumber
    actor User as User / Student / Driver
    participant Browser as Landing Page (index.html)
    participant API as Backend (/api/institutions/resolve-code)
    participant DB as Supabase PostgreSQL

    User->>Browser: Enters access code (e.g. WIMB-PCE-...)
    Browser->>API: POST /api/institutions/resolve-code { code }
    Note over API: Rate limit check (max 20 req/min)
    Note over API: Normalize input & compute HMAC-SHA-256 hash
    API->>DB: Query active code record by code_hash
    DB-->>API: Return { institution_id, status, expires_at }
    API->>DB: Query institutions table for status & public metadata
    DB-->>API: Return { name, code, type, status }
    API-->>Browser: Return { ok: true, institution: { id, name, code, type } }
    Note over Browser: Store current_institution in sessionStorage
    Browser->>User: Displays "Welcome to [Institution Name]" with login options
```

---

## 5. Lifecycle Management

### 5.1 Initial Generation
- Performed exclusively by the **Platform Super Admin (Developer)** in the Developer Super Admin Dashboard (`/super-admin.html`).
- The developer copies the code from the One-Time Reveal Modal and securely transmits it to the institution's transit authority.

### 5.2 Access Code Rotation
- **Platform Developer:** Can rotate an institution's code at any time from the Super Admin Console.
- **Institution Administrator:** Can rotate their own code under **Admin Dashboard → Settings → Institution** *only* if the developer has explicitly enabled the `allow_admin_code_rotation` flag for that institution.
- **Immediate Invalidation:** The previous active code status is set to `'revoked'` with timestamp `revoked_at = NOW()`. Any user attempting to use the old code is immediately rejected.
- **Data Integrity:** Code rotation **does not** delete buses, trips, drivers, or students. Existing authenticated sessions remain intact unless explicitly revoked.

### 5.3 Access Code Revocation
- If an access code is compromised, the developer can revoke the code immediately without generating a replacement.
- While revoked, public resolution attempts for that institution fail with:
  `"This access code has been revoked or is inactive."`

---

## 6. Access Code Best Practices for Campus Administrators

1. **Secure Distribution:** Share the code through official institution channels (e.g., student orientation portal, intranet, official campus mobile communication).
2. **Do Not Post Publicly on Billboards:** Treat the code as an internal campus identifier.
3. **Scheduled Rotation:** Rotate the code at the beginning of each academic semester or annual school year.
4. **Emergency Rotation:** If unauthorized individuals obtain access, navigate to **Settings → Institution** and click **Rotate Access Code** to revoke the old code instantly.

