# 🚌 Where Is My Bus (WIMB)

## Multi-Institution College Transportation Management Platform

> A production-oriented real-time transportation management system designed to improve campus mobility through live GPS tracking, secure authentication, route intelligence, and centralized fleet monitoring.

![Status](https://img.shields.io/badge/Status-Production%20Ready-success)
![Platform](https://img.shields.io/badge/Platform-Web%20%2B%20PWA-blue)
![Backend](https://img.shields.io/badge/Backend-Node.js-green)
![Database](https://img.shields.io/badge/Database-Supabase-orange)
![Security](https://img.shields.io/badge/Security-JWT%20%2B%20RLS-red)

---

# 🚀 Overview

BusTrack is a full-stack transportation management platform developed to modernize college bus operations through real-time vehicle tracking, secure authentication, route monitoring, and centralized administration.

The platform enables students to monitor bus locations live, drivers to share trip updates seamlessly, and administrators to supervise the entire transportation ecosystem through a dedicated control panel.

Unlike traditional GPS demonstrations, BusTrack incorporates location filtering, security policies, real-time synchronization mechanisms, and scalable cloud architecture suitable for real-world deployment.

---

# ⭐ Highlights

✅ Real-Time GPS Tracking

✅ Multi-Role Authentication System

✅ JWT-Based Security Architecture

✅ Supabase Realtime Integration

✅ Progressive Web Application (PWA)

✅ Kalman Filter Location Smoothing

✅ Role-Based Access Control (RBAC)

✅ Cloud-Based Infrastructure

✅ Production-Oriented Backend

✅ Security Hardened APIs

✅ Multi-Institution Tenancy (WIMB Codes & 8–10 Digit Institutional PINs)

✅ Super Admin Portal with TOTP 2FA & Audit Logging

✅ Super Admin Data & AI Center (Per-Institution Isolated Datasets & ETA Models)

✅ Ephemeral ECDH (P-256) + AES-256-GCM Encrypted Dataset Transfers

✅ Dynamic OSRM Road Route Lines & Smooth Glide Marker Animation

---

# 🎯 Problem Statement

Managing college transportation manually creates several challenges:

* Students have no visibility of bus locations.
* Drivers cannot efficiently share live updates.
* Administrators lack centralized monitoring.
* GPS location data often contains inaccuracies.
* Traditional tracking systems are expensive and difficult to maintain.

BusTrack solves these challenges through a scalable cloud-based solution providing live location tracking, secure access control, and operational transparency.

---

# ✨ Features

## 👨‍🎓 Student Portal

* Live bus tracking
* Interactive map visualization
* Route monitoring
* Driver information display
* Mobile responsive interface
* Real-time vehicle updates

---

## 🚍 Driver Portal

* Secure authentication
* Start and stop trip controls
* Live GPS location sharing
* Route progression monitoring
* Session management
* Real-time synchronization

---

## 🛡️ Institutional Admin Dashboard

* Transportation management panel (mobile & desktop responsive)
* Driver & bus management with composite tenant isolation
* Live online fleet monitoring
* Trip history & destination configuration
* Institutional PIN & staff credential management

---

## 👑 Platform Super Admin Console

* Isolated login route (`/super-admin-login.html`, hidden from common login page)
* Multi-institution registration, activation, access code rotation & PIN management
* RFC 6238 TOTP Two-Factor Authentication & platform audit logs
* **Data & AI Center** (strictly Super Admin only, per institution — never mixed across colleges):
  * CSV, Excel (`.xlsx`), and AI Training Dataset (`.zip`) exports with manifest
  * Automatic **ECDH P-256 + HKDF-SHA-256 + AES-256-GCM** end-to-end encryption in transit (auto-decrypted in the verified Super Admin browser; optional `.enc` passphrase archive mode via API)
  * Institution-specific ETA/delay model calibration & transport report generation
  * Backup-verified safe historical GPS cleanup (preserves active trips, summaries & analytics)

---

# 📍 Real-Time Tracking System

The core functionality of BusTrack revolves around efficient and reliable vehicle tracking.

### Tracking Technologies

* GPS Integration (3-second update cadence matching student polling)
* Sequence-validated (`client_seq`) live row updates preventing stale overwrites
* Dynamic OSRM road route lines (morning shift auto-detected via IST time)
* Server-cached Nominatim reverse geocoding (24 h cache, ≤ 1 req/sec global gate)
* Smooth `requestAnimationFrame` bus marker gliding & movement-gated camera follow
* Supabase Realtime & offline GPS queue resilience

### Location Accuracy Enhancement

Raw GPS coordinates frequently contain signal noise and positional fluctuations.

To improve user experience and tracking reliability, BusTrack implements a Kalman Filter to smooth incoming coordinates before rendering them on the map.

This reduces sudden jumps and improves perceived location accuracy.

---

# 🔒 Security & Multi-Tenant Architecture

Security and strict institution isolation are core design pillars ([Terms & Privacy](privacy-policy.html)):

### Authentication & Institution Identification

* Multi-Institution WIMB Access Codes (128-bit CSPRNG, HMAC-SHA-256)
* Dedicated 8–10 Digit Institutional PINs (HMAC blind index + Bcrypt)
* Persistent Role Sessions with `token_version` Server-Side Invalidation
* RFC 6238 TOTP Two-Factor Authentication for Platform Super Admins

### Authorization & Tenant Isolation

* Role-Based Access Control (Student/Faculty, Driver, Institutional Admin, Super Admin)
* Isolated Super Admin Route (`/super-admin-login.html`, omitted from landing page)
* Composite `(institution_id, username)` Account Constraints (supports duplicate usernames across institutions)

### Data Security

* Strict Supabase Row Level Security (RLS) Partitioned by `institution_id`
* Super Admin–Only RLS (`jwt_is_super_admin()`) on AI, Analytics, Export & Deletion Tables
* Ephemeral ECDH (P-256) + HKDF-SHA-256 + AES-256-GCM End-to-End Encrypted Dataset Transfers
* Bcrypt & HMAC-SHA-256 Credential Hashing
* API Rate Limiting, Helmet CSP & Security Headers

These measures ensure users only access resources relevant to their assigned role.

---

# 🔐 Privacy Policy & Data Protection

*Effective Date: December 27, 2026 — Full legal page: [privacy-policy.html](privacy-policy.html)*

### 1. Information We Collect
* **Account & Role Identifiers:** Name and verified email for Google Sign-In campus users; institution-scoped usernames and encrypted session metadata for drivers and institutional administrators.
* **Live Telemetry (Active Trips Only):** GPS latitude, longitude, speed, heading, accuracy tier, and periodic heartbeats transmitted while a driver's trip is active. Offline queued points are cleared when a trip ends.
* **Safety & Operational Records:** Emergency SOS alerts, dispatch chat messages (text and voice notes) between drivers and campus admins, and administrative audit logs.

### 2. How Data Is Used
Data is used strictly to operate real-time campus bus tracking, compute road-network ETAs and trip analytics, support driver–admin safety dispatch, and enforce multi-tenant auditing. **We never sell personal data or use student/staff telemetry for advertising.**

### 3. Security, Encryption & Multi-Tenant Isolation
* **Transport & Credentials:** All traffic runs over HTTPS/TLS. Institution Access Codes and Institutional PINs are stored as keyed HMAC-SHA-256 digests and adaptive `bcrypt` hashes — never in plaintext in the database or browser storage.
* **Strict Tenant Isolation:** All records are partitioned by `institution_id` with backend authorization checks and PostgreSQL Row Level Security (RLS).
* **Super Admin Data & AI Isolation:** Historical GPS logs, trip analytics, AI models, predictions, and exports are restricted strictly to authenticated Platform Super Admins via `jwt_is_super_admin()` RLS policies. Institution datasets are **never combined** across colleges by default.
* **Encrypted Exports:** Super Admin dataset downloads are automatically encrypted in transit using ephemeral **ECDH (P-256) + HKDF-SHA-256 + AES-256-GCM** and decrypted strictly inside the verified Super Admin browser session. Optional offline `.enc` archival backups use passphrase-based AES-256-GCM.

### 4. Third-Party Infrastructure
* **Supabase** (PostgreSQL & Realtime)
* **Render** (Application hosting)
* **Google Identity Services** (Campus OAuth sign-in)
* **OpenStreetMap / CartoDB** (Map tiles)
* **OSRM** (Rate-limited road route geometry & ETA)
* **Nominatim** (Cached server-side reverse geocoding)

Each provider receives only the minimum technical data needed to perform its function.

### 5. Data Retention, Safe Deletion & User Rights
* Active trip telemetry and SOS/chat messages are retained only as required for campus transport operations and review.
* Historical completed-trip GPS rows may be cleaned up by Platform Super Admins only after a verified backup export and explicit confirmation; active trips, completed trip summaries, and trip analytics remain preserved.
* Users may revoke browser storage or device location permissions at any time, or contact their Institutional Administrator to request modification or deletion of their campus account records.

### 6. Real-Time GPS & Background Tracking Notice
ETA metrics and live map markers depend on mobile GPS signals, cellular coverage, and road routing data. In web browser / PWA environments, tracking continues across supported tab switches and window minimization with offline queueing; locking the screen, closing the tab/PWA, or OS force-stop halts browser JavaScript execution unless a native Android background service is installed.

---

# ⚡ Performance Optimizations

Several optimization techniques were implemented to improve scalability and responsiveness.

### Improvements

* Realtime Data Synchronization
* Optimized Database Queries
* Efficient Location Updates
* Reduced Network Overhead
* Session-Based State Management
* GPS Data Smoothing
* Lightweight Frontend Rendering

---

# 📊 Technical Complexity

This project demonstrates practical experience with:

* Full-Stack Application Development
* Real-Time Systems Engineering
* Cloud Database Architecture
* Authentication & Authorization
* GPS Data Processing
* Security Engineering
* Location-Based Services
* API Development
* State Management
* Progressive Web Applications

---

# 🏗 System Architecture

```text
Student Portal
       │
       ▼
Node.js Backend
       │
       ▼
Authentication Layer
       │
       ▼
Supabase Database
       │
       ▼
Realtime Synchronization
       │
       ▼
Driver Location Updates
       │
       ▼
Live Map Visualization
```

---

# 🛠 Technology Stack

## Frontend

* HTML5
* CSS3
* JavaScript (ES6)

## Backend

* Node.js
* Express.js

## Database

* Supabase
* PostgreSQL

## Mapping

* OpenStreetMap
* Leaflet.js

## Security

* JWT
* Bcrypt
* Helmet
* Rate Limiter
* RLS Policies

## Deployment

* Render
* Supabase Cloud

---

# 📱 Progressive Web Application

BusTrack is designed as a Progressive Web Application (PWA).

Benefits include:

* Installable on mobile devices
* Faster loading experience
* App-like interaction
* Improved accessibility
* Better user engagement

---

# 🧩 Engineering Challenges Solved

## Problem 1

GPS coordinates were inconsistent due to signal fluctuations.

### Solution

Implemented Kalman Filtering to smooth coordinate updates and improve location accuracy.

---

## Problem 2

Unauthorized access to transportation information.

### Solution

Implemented JWT Authentication and Supabase Row Level Security policies.

---

## Problem 3

Scalability of live location updates.

### Solution

Utilized Supabase Realtime architecture with optimized synchronization logic.

---

# 📂 Project Structure

```text
BusTrack
│
├── Student Portal
├── Driver Portal
├── Admin Dashboard
├── Backend API
├── Authentication Module
├── Realtime Synchronization Layer
├── GPS Processing Module
├── Route Management System
├── Security Policies
└── PWA Support
```

---

# 🔮 Future Enhancements

* Native Android Background Location Wrapper (Capacitor Foreground Service for post-termination tracking)
* Web Push Proximity Notifications
* Predictive Route & Traffic Optimization

---

# 📜 Legal & Documentation

* [Terms & Conditions & Privacy Policy](privacy-policy.html)
* [Multi-Tenant Architecture](MULTI_TENANT_ARCHITECTURE.md)
* [Database Migration Guide](DATABASE_MIGRATION_GUIDE.md)
* [Deployment Guide](DEPLOYMENT_GUIDE.md)
* [Security Test Report](SECURITY_TEST_REPORT.md)

---

# 📸 Screenshots

---

# 💡 Key Learnings

Through this project I gained practical experience in:

* Full-Stack Development
* Real-Time Applications
* Cloud Databases
* Authentication & Authorization
* Security Engineering
* GPS Tracking Systems
* Location-Based Services
* System Architecture Design
* Production-Oriented Software Development

---

# 👨‍💻 About the Developer

### Felix Danie Jose

B.Tech – Artificial Intelligence & Machine Learning

Passionate about building scalable software systems that combine cloud infrastructure, real-time technologies, and intelligent applications to solve real-world problems.

### Areas of Interest

* Artificial Intelligence
* Machine Learning
* Full-Stack Engineering
* Cloud Computing
* Real-Time Systems
* Software Architecture

---

⭐ If you found this project interesting, consider giving it a star.


<img width="1401" height="857" alt="image" src="https://github.com/user-attachments/assets/12860509-87c1-4d91-81a8-50c3cc1a92ae" />

<img width="1432" height="862" alt="image" src="https://github.com/user-attachments/assets/bf7d3cd5-6280-482d-b4aa-f8a453f68982" />
<img width="1912" height="952" alt="image" src="https://github.com/user-attachments/assets/e2755a22-476a-4dd9-b6d9-19740a0f525b" />
<img width="1906" height="915" alt="image" src="https://github.com/user-attachments/assets/049f9cd0-ceda-42d4-8d1e-86d35904674e" />

<img width="1911" height="902" alt="image" src="https://github.com/user-attachments/assets/952c1c50-d6e3-4f33-a6eb-eb091e1f8f8b" />
<img width="1266" height="911" alt="image" src="https://github.com/user-attachments/assets/0de37ed2-3417-40ae-96d8-8ffa79433c56" />
