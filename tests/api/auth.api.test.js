import { beforeAll, describe, expect, it } from 'vitest';
import {
  clearAccounts,
  emulatorIsUp,
  errorCode,
  lookup,
  sendPasswordReset,
  signIn,
  signUp,
  uniqueEmail,
} from './authClient.js';

// Contract and regression tests for the auth backend that AppViewModel depends on.
// The Firebase Android SDK turns these REST error codes into the exception types
// that AppViewModel.register()/login()/resetPassword() map to user-facing messages:
//   EMAIL_EXISTS                     -> FirebaseAuthUserCollisionException -> "Email already exists"
//   INVALID_EMAIL / WEAK_PASSWORD    -> FirebaseAuthInvalidCredentialsException
//   INVALID_PASSWORD                 -> FirebaseAuthInvalidCredentialsException -> "Invalid email or password"
//   EMAIL_NOT_FOUND                  -> FirebaseAuthInvalidUserException        -> "Invalid email or password"
// If the backend changes these codes, the app shows the wrong message, so they are pinned here.

const PASSWORD = 'secret123';

beforeAll(async () => {
  if (!(await emulatorIsUp())) {
    throw new Error(
      'Firebase Auth emulator is not running. Use `npm run test:api` (starts it for you) ' +
        'or `npm run emulator` in another terminal.',
    );
  }
  await clearAccounts();
});

describe('register (accounts:signUp)', () => {
  it('creates an account and returns a session token for a valid email/password', async () => {
    const email = uniqueEmail('register');
    const res = await signUp(email, PASSWORD);

    expect(res.status).toBe(200);
    expect(res.body.email).toBe(email);
    expect(res.body.idToken).toEqual(expect.any(String));
    expect(res.body.refreshToken).toEqual(expect.any(String));
    expect(res.body.localId).toEqual(expect.any(String));
  });

  it('rejects a duplicate email with EMAIL_EXISTS', async () => {
    const email = uniqueEmail('dup');
    await signUp(email, PASSWORD);

    const res = await signUp(email, PASSWORD);

    expect(res.status).toBe(400);
    expect(errorCode(res.body)).toBe('EMAIL_EXISTS');
  });

  it('rejects passwords shorter than 6 characters with WEAK_PASSWORD (matches app-side rule)', async () => {
    const res = await signUp(uniqueEmail('weak'), '123');

    expect(res.status).toBe(400);
    expect(errorCode(res.body)).toBe('WEAK_PASSWORD');
  });

  it.each(['notanemail', 'missing-at.com', 'user@'])(
    'rejects malformed email "%s" with INVALID_EMAIL',
    async (email) => {
      const res = await signUp(email, PASSWORD);

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('INVALID_EMAIL');
    },
  );
});

describe('login (accounts:signInWithPassword)', () => {
  it('signs in a registered user and returns a token that resolves to the same account', async () => {
    const email = uniqueEmail('login');
    const created = await signUp(email, PASSWORD);

    const res = await signIn(email, PASSWORD);

    expect(res.status).toBe(200);
    expect(res.body.localId).toBe(created.body.localId);
    expect(res.body.registered).toBe(true);

    const who = await lookup(res.body.idToken);
    expect(who.status).toBe(200);
    expect(who.body.users[0].email).toBe(email);
  });

  it('rejects a wrong password with INVALID_PASSWORD', async () => {
    const email = uniqueEmail('wrongpw');
    await signUp(email, PASSWORD);

    const res = await signIn(email, 'not-the-password');

    expect(res.status).toBe(400);
    expect(errorCode(res.body)).toBe('INVALID_PASSWORD');
  });

  it('rejects an unknown email with EMAIL_NOT_FOUND', async () => {
    const res = await signIn(uniqueEmail('ghost'), PASSWORD);

    expect(res.status).toBe(400);
    expect(errorCode(res.body)).toBe('EMAIL_NOT_FOUND');
  });

  it('issues independent sessions for repeated logins', async () => {
    const email = uniqueEmail('multi');
    await signUp(email, PASSWORD);

    const [a, b] = await Promise.all([signIn(email, PASSWORD), signIn(email, PASSWORD)]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.localId).toBe(b.body.localId);
  });
});

describe('password reset (accounts:sendOobCode)', () => {
  it('accepts a reset request for a registered user', async () => {
    const email = uniqueEmail('reset');
    await signUp(email, PASSWORD);

    const res = await sendPasswordReset(email);

    expect(res.status).toBe(200);
    expect(res.body.email).toBe(email);
  });
});

describe('responsiveness (regression guard)', () => {
  it('completes a register + login round trip in under 2 seconds', async () => {
    const email = uniqueEmail('timing');
    const reg = await signUp(email, PASSWORD);
    const login = await signIn(email, PASSWORD);

    expect(reg.status).toBe(200);
    expect(login.status).toBe(200);
    expect(reg.ms + login.ms).toBeLessThan(2000);
  });
});
