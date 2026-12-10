import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getDatabase } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';
import { getFirestore } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// Firebase Console -> Proje Ayarları -> Web Uygulaması kısmından kendi bilgilerini yapıştır
export const firebaseConfig = {
  apiKey: "AIzaSyCVl-Pbhl1V5lITRvbCTed3R6DPSS42QO8",
  authDomain: "sync-watch-712a1.firebaseapp.com",
  databaseURL: "https://sync-watch-712a1-default-rtdb.firebaseio.com",
  projectId: "sync-watch-712a1",
  storageBucket: "sync-watch-712a1.firebasestorage.app",
  messagingSenderId: "588433217908",
  appId: "1:588433217908:web:3e3926177865d337357421"
};

export const isFirebaseConfigured = !Object.values(firebaseConfig).some(
  (val) => typeof val === 'string' && val.startsWith('BURAYA_')
);

export const app = initializeApp(firebaseConfig);
export const rtdb = getDatabase(app);
export const db = getFirestore(app);

export function checkFirebaseConnection() {
  return {
    configured: isFirebaseConfigured,
    projectId: firebaseConfig.projectId
  };
}