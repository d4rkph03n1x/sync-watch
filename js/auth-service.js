import { db } from './firebase-config.js';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// Her tarayıcı sekmesi bağımsız oturum tutar; böylece aynı cihazda iki sekmede iki farklı hesapla test yapılabilir.
const SESSION_KEY = 'syncwatch_tab_session_user';

export const SECURITY_QUESTIONS = [
  'İlk evcil hayvanınızın adı neydi?',
  'En sevdiğiniz tarihi kişilik kimdir?',
  'En sevdiğiniz öğretmeninizin adı neydi?',
  'Doğduğunuz veya çocukluğunuzun geçtiği ilçe nedir?'
];

export async function sha256Hex(text) {
  const normalized = String(text ?? '').trim();
  const data = new TextEncoder().encode(normalized);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function normalizeUsername(username) {
  return String(username ?? '').trim().toLowerCase();
}

export function getCurrentSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setCurrentSession(sessionData) {
  if (!sessionData) {
    sessionStorage.removeItem(SESSION_KEY);
    return;
  }
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(sessionData));
}

export function logoutUser() {
  setCurrentSession(null);
  updateUserHeaderUI(null);
}

export function updateUserHeaderUI(session) {
  const badge = document.getElementById('currentUserBadge');
  const btnLogout = document.getElementById('btnLogoutUser');
  if (!badge) return;

  if (session && session.username) {
    badge.textContent = `${session.username} (${session.userId})`;
    badge.classList.remove('d-none');
    btnLogout?.classList.remove('d-none');
  } else {
    badge.textContent = '';
    badge.classList.add('d-none');
    btnLogout?.classList.add('d-none');
  }
}

function generateUserId() {
  const randomNum = Math.floor(1000 + Math.random() * 9000);
  return `USR-${randomNum}`;
}

export async function registerAccount({ username, password, securityQuestion, securityAnswer }) {
  const cleanName = String(username ?? '').trim();
  const normName = normalizeUsername(cleanName);

  if (cleanName.length < 3) {
    throw new Error('Kullanıcı adı en az 3 karakter olmalıdır.');
  }
  if (!password || password.length < 4) {
    throw new Error('Şifre en az 4 karakter olmalıdır.');
  }
  if (!securityQuestion) {
    throw new Error('Lütfen bir güvenlik sorusu seç.');
  }
  if (!securityAnswer || !securityAnswer.trim()) {
    throw new Error('Lütfen güvenlik sorusunun cevabını gir.');
  }

  const usernameRef = doc(db, 'usernames', normName);
  const existingNameSnap = await getDoc(usernameRef);
  if (existingNameSnap.exists()) {
    throw new Error('Bu kullanıcı adı zaten alınmış. Başka bir kullanıcı adı dene.');
  }

  const userId = generateUserId();
  const passwordHash = await sha256Hex(password);
  const answerHash = await sha256Hex(normalizeUsername(securityAnswer));

  const userDocRef = doc(db, 'users', userId);
  await setDoc(userDocRef, {
    userId,
    username: cleanName,
    usernameLower: normName,
    passwordHash,
    securityQuestion,
    securityAnswerHash: answerHash,
    createdAt: serverTimestamp()
  });

  await setDoc(usernameRef, {
    userId,
    username: cleanName,
    createdAt: serverTimestamp()
  });

  const session = { userId, username: cleanName };
  setCurrentSession(session);
  updateUserHeaderUI(session);
  return session;
}

export async function loginAccount({ username, password }) {
  const normName = normalizeUsername(username);
  if (!normName || !password) {
    throw new Error('Kullanıcı adı ve şifre zorunludur.');
  }

  const nameSnap = await getDoc(doc(db, 'usernames', normName));
  if (!nameSnap.exists()) {
    throw new Error('Bu kullanıcı adına ait hesap bulunamadı.');
  }

  const { userId } = nameSnap.data();
  const userSnap = await getDoc(doc(db, 'users', userId));
  if (!userSnap.exists()) {
    throw new Error('Kullanıcı kaydı bulunamadı.');
  }

  const userData = userSnap.data();
  const inputHash = await sha256Hex(password);
  if (inputHash !== userData.passwordHash) {
    throw new Error('Şifre hatalı.');
  }

  const session = { userId: userData.userId, username: userData.username };
  setCurrentSession(session);
  updateUserHeaderUI(session);
  return session;
}

export async function fetchUserSecurityQuestion(username) {
  const normName = normalizeUsername(username);
  if (!normName) {
    throw new Error('Önce kullanıcı adını gir.');
  }

  const nameSnap = await getDoc(doc(db, 'usernames', normName));
  if (!nameSnap.exists()) {
    throw new Error('Bu kullanıcı adı sistemde kayıtlı değil.');
  }

  const { userId } = nameSnap.data();
  const userSnap = await getDoc(doc(db, 'users', userId));
  if (!userSnap.exists()) {
    throw new Error('Kullanıcı kaydı bulunamadı.');
  }

  const userData = userSnap.data();
  return {
    userId: userData.userId,
    username: userData.username,
    securityQuestion: userData.securityQuestion
  };
}

export async function resetPasswordWithSecurityAnswer({ username, securityAnswer, newPassword }) {
  const normName = normalizeUsername(username);
  if (!normName) {
    throw new Error('Kullanıcı adı gerekli.');
  }
  if (!securityAnswer || !securityAnswer.trim()) {
    throw new Error('Güvenlik sorusu cevabını gir.');
  }
  if (!newPassword || newPassword.length < 4) {
    throw new Error('Yeni şifre en az 4 karakter olmalıdır.');
  }

  const nameSnap = await getDoc(doc(db, 'usernames', normName));
  if (!nameSnap.exists()) {
    throw new Error('Kullanıcı adı bulunamadı.');
  }

  const { userId } = nameSnap.data();
  const userRef = doc(db, 'users', userId);
  const userSnap = await getDoc(userRef);
  if (!userSnap.exists()) {
    throw new Error('Kullanıcı kaydı bulunamadı.');
  }

  const userData = userSnap.data();
  const answerHash = await sha256Hex(normalizeUsername(securityAnswer));
  if (answerHash !== userData.securityAnswerHash) {
    throw new Error('Güvenlik sorusu cevabı hatalı.');
  }

  const newPasswordHash = await sha256Hex(newPassword);
  await updateDoc(userRef, {
    passwordHash: newPasswordHash,
    passwordUpdatedAt: serverTimestamp()
  });

  return { userId: userData.userId, username: userData.username };
}