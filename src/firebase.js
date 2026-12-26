import { initializeApp, deleteApp } from 'firebase/app';
import { getAuth, createUserWithEmailAndPassword, signOut } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { getStorage } from 'firebase/storage';

const firebaseConfig = {
  apiKey: "AIzaSyA5rjgByC-rFVZd9bOdG6mPOKl04OruJYc",
  authDomain: "jyothi-infotech-service-app.firebaseapp.com",
  projectId: "jyothi-infotech-service-app",
  storageBucket: "jyothi-infotech-service-app.firebasestorage.app",
  messagingSenderId: "136205529906",
  appId: "1:136205529906:web:2382e6c0f3eba7c3c61d2b",
  measurementId: "G-8ME46PQQPH"
};

export const isFirebaseConfigured = Boolean(
  firebaseConfig.apiKey &&
    firebaseConfig.projectId &&
    firebaseConfig.appId &&
    !String(firebaseConfig.apiKey).includes('your_api_key')
);

let app = null;
let auth = null;
let db = null;
let storage = null;

if (isFirebaseConfigured) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
  storage = getStorage(app);
}

/**
 * Allows CEO or Admin to create a new Firebase Auth staff login without signing out
 * the currently authenticated session.
 */
export async function createStaffAuthAccount(email, password) {
  if (!isFirebaseConfigured) {
    throw new Error('Firebase is not configured.');
  }
  const secondaryApp = initializeApp(firebaseConfig, `StaffCreator_${Date.now()}`);
  try {
    const secondaryAuth = getAuth(secondaryApp);
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    const uid = cred.user.uid;
    await signOut(secondaryAuth);
    return uid;
  } finally {
    await deleteApp(secondaryApp);
  }
}

export { app, auth, db, storage };
