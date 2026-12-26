/**
 * Firebase Authentication ONLY (No Firestore, No Firebase Storage).
 * All database, photo storage, notifications, and AI run on Cloudflare (D1 + R2 + Pages Functions).
 */
import { initializeApp, deleteApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  createUserWithEmailAndPassword
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';

export const firebaseConfig = {
  apiKey: 'AIzaSyA5rjgByC-rFVZd9bOdG6mPOKl04OruJYc',
  authDomain: 'jyothi-infotech-service-app.firebaseapp.com',
  projectId: 'jyothi-infotech-service-app',
  storageBucket: 'jyothi-infotech-service-app.firebasestorage.app',
  messagingSenderId: '136205529906',
  appId: '1:136205529906:web:2382e6c0f3eba7c3c61d2b',
  measurementId: 'G-8ME46PQQPH'
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

export { signInWithEmailAndPassword, signOut, onAuthStateChanged };

/**
 * Creates a new Firebase Auth login for a staff member using an isolated secondary app
 * so the currently signed-in CEO / Admin stays logged in.
 */
export async function createStaffAuthAccount(email, password) {
  const tempName = `staff-create-${Date.now()}`;
  const secondaryApp = initializeApp(firebaseConfig, tempName);
  const secondaryAuth = getAuth(secondaryApp);
  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    const uid = cred.user.uid;
    await signOut(secondaryAuth);
    return uid;
  } finally {
    await deleteApp(secondaryApp);
  }
}
