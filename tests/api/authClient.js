// Minimal client for the Firebase Auth (Identity Toolkit) REST API.
// The Android app calls these same endpoints through the Firebase Auth SDK.
// Tests point it at the local Auth Emulator and never at the real Firebase project.

export const EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099';
export const PROJECT_ID = process.env.FIREBASE_PROJECT_ID ?? 'demo-dontchaoda';
const API_KEY = 'fake-api-key'; // the emulator accepts any key

const base = `http://${EMULATOR_HOST}/identitytoolkit.googleapis.com/v1`;

async function call(method, body) {
  const started = performance.now();
  const res = await fetch(`${base}/${method}?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, body: json, ms: performance.now() - started };
}

export const signUp = (email, password) =>
  call('accounts:signUp', { email, password, returnSecureToken: true });

export const signIn = (email, password) =>
  call('accounts:signInWithPassword', { email, password, returnSecureToken: true });

export const lookup = (idToken) => call('accounts:lookup', { idToken });

export const sendPasswordReset = (email) =>
  call('accounts:sendOobCode', { requestType: 'PASSWORD_RESET', email });

export async function clearAccounts() {
  await fetch(`http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/accounts`, {
    method: 'DELETE',
  });
}

export async function emulatorIsUp() {
  try {
    await fetch(`http://${EMULATOR_HOST}/`);
    return true;
  } catch {
    return false;
  }
}

let counter = 0;
export const uniqueEmail = (tag = 'user') =>
  `${tag}.${Date.now()}.${process.pid}.${counter++}@dontchaoda.test`;

/** Firebase returns e.g. "WEAK_PASSWORD : Password should be ..."; keep just the code. */
export const errorCode = (body) => body?.error?.message?.split(' ')[0];
