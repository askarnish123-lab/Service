# Jyothi Infotech — Service & Inventory Portal

Internal web application for **Jyothi Infotech** staff and CEO to manage customer device service workflows, live camera photo capture (product & serial number), manual customer estimation approvals, engineer assignment, real-time spare parts inventory tracking, dispatch (In-Person, Courier, Bus Parcel), and assigned-engineer payment verification.

Built with **Vite + Tailwind CSS + Firebase (Auth, Firestore, Storage)** and ready to deploy on **Cloudflare Pages**.

---

## 1. Firebase Setup (5 Minutes)

1. Go to [Firebase Console](https://console.firebase.google.com/) and create a new project (e.g., `jyothi-infotech-service`).
2. **Enable Authentication:**
   - Open **Build → Authentication → Sign-in method**.
   - Enable **Email/Password**.
   - Go to **Users → Add user** and create the **CEO account** (e.g., `ceo@jyothiinfotech.com` + password).
3. **Enable Cloud Firestore:**
   - Open **Build → Firestore Database → Create database** (choose `asia-south1` Mumbai for lowest latency in Tamil Nadu).
   - Start in **Production mode**.
   - Open the **Rules** tab and paste the contents of `firestore.rules` from this repo (or deploy via Firebase CLI: `firebase deploy --only firestore:rules,storage`).
4. **Enable Firebase Storage (for Product & Serial Number Photos):**
   - Open **Build → Storage → Get started**.
   - Open the **Rules** tab and paste the contents of `storage.rules` from this repo.
5. **Register the Web App:**
   - Go to **Project Settings → Your apps → Web (`</>`)** and register the app.
   - Copy the 6 config values (`apiKey`, `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, `appId`).

---

## 2. Deploy to Cloudflare Pages from Git

1. Push all files in this folder to your GitHub or GitLab repository:
   ```bash
   git init
   git add .
   git commit -m "Initial Jyothi Infotech Service Portal"
   git branch -M main
   git remote add origin <YOUR_GIT_REPO_URL>
   git push -u origin main
   ```
2. Open [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages → Create → Pages → Connect to Git**.
3. Select your repository and configure the build settings:
   - **Framework preset:** `Vite` (or `None`)
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
4. Under **Environment variables (Production & Preview)**, add all 6 variables from `.env.example`:
   - `VITE_FIREBASE_API_KEY`
   - `VITE_FIREBASE_AUTH_DOMAIN`
   - `VITE_FIREBASE_PROJECT_ID`
   - `VITE_FIREBASE_STORAGE_BUCKET`
   - `VITE_FIREBASE_MESSAGING_SENDER_ID`
   - `VITE_FIREBASE_APP_ID`
5. Click **Save and Deploy**. Cloudflare Pages builds the site over HTTPS (required for browser live camera access).
6. **Important:** In Firebase Console → **Authentication → Settings → Authorized domains**, add your Cloudflare Pages domain (e.g., `jyothi-infotech-service.pages.dev` or your custom domain).

---

## 3. First Login & Adding Staff

1. Open your deployed Cloudflare Pages URL and sign in with the **CEO email and password** you created in Firebase Authentication.
2. Complete the one-time **CEO Profile** form (select role `CEO / Admin`).
3. Go to **Staff & CEO → Create Staff Login** to create email/password accounts for each Jyothi Infotech engineer directly from the app.

---

## Local Development

```bash
cp .env.example .env
# Fill in your Firebase values in .env
npm install
npm run dev
```
