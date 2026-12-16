'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');

const PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEA8hr9gwggn9Cd51COJBCq+RWggIUuc8gGsgtUnfMjVe8=',
  '-----END PUBLIC KEY-----'
].join('\n');
const MACHINE_SALT = 'Selecta-license-machine-binding-v1';
const DAY_MS = 24 * 60 * 60 * 1000;
const LICENSE_TYPES = new Set(['annual', 'trial', 'perpetual']);

function licenseError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function machineFingerprintInput(machine = os) {
  const cpu = machine.cpus()[0];
  return [
    machine.hostname(),
    machine.platform(),
    machine.arch(),
    cpu && cpu.model ? cpu.model : ''
  ].join('\0');
}

function deriveMachineKey(machine = os) {
  return crypto.scryptSync(machineFingerprintInput(machine), MACHINE_SALT, 32);
}

function parseLicenseCode(code, publicKey) {
  try {
    if (typeof code !== 'string' || code.length > 16384) throw new Error('invalid');
    const match = /^SLCT-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(code.trim());
    if (!match) throw new Error('invalid');
    const payloadBytes = Buffer.from(match[1], 'base64url');
    const signature = Buffer.from(match[2], 'base64url');
    if (payloadBytes.toString('base64url') !== match[1] || signature.toString('base64url') !== match[2]) {
      throw new Error('invalid');
    }
    if (!crypto.verify(null, payloadBytes, publicKey, signature)) throw new Error('invalid');
    const payload = JSON.parse(payloadBytes.toString('utf8'));
    if (
      !payload ||
      payload.v !== 1 ||
      typeof payload.codeId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.codeId) ||
      typeof payload.licensee !== 'string' ||
      payload.licensee.trim().length === 0 ||
      payload.licensee.length > 200 ||
      !Number.isSafeInteger(payload.days) ||
      payload.days < 0 ||
      payload.days > 36500 ||
      !LICENSE_TYPES.has(payload.type) ||
      (payload.type !== 'perpetual' && payload.days < 1) ||
      typeof payload.issuedAt !== 'string' ||
      !Number.isFinite(Date.parse(payload.issuedAt))
    ) {
      throw new Error('invalid');
    }
    return payload;
  } catch {
    throw licenseError('INVALID_LICENSE_CODE');
  }
}

class LicenseManager {
  constructor(options = {}) {
    if (!options.userDataPath) throw new TypeError('userDataPath obbligatorio');
    this.filePath = path.join(options.userDataPath, 'license.dat');
    this.publicKey = options.publicKey !== undefined ? options.publicKey : PUBLIC_KEY_PEM;
    this.now = options.now || (() => Date.now());
    this.machine = options.machine || os;
  }

  _encrypt(data) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', deriveMachineKey(this.machine), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return JSON.stringify({
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: ciphertext.toString('base64')
    });
  }

  _decrypt(serialized) {
    try {
      const envelope = JSON.parse(serialized);
      if (!envelope || typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.data !== 'string') {
        throw new Error('invalid envelope');
      }
      const iv = Buffer.from(envelope.iv, 'base64');
      const tag = Buffer.from(envelope.tag, 'base64');
      const ciphertext = Buffer.from(envelope.data, 'base64');
      if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) throw new Error('invalid envelope');
      const decipher = crypto.createDecipheriv('aes-256-gcm', deriveMachineKey(this.machine), iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      const state = JSON.parse(plaintext);
      if (
        !state ||
        state.version !== 1 ||
        typeof state.licensee !== 'string' ||
        !LICENSE_TYPES.has(state.licenseType) ||
        !Number.isFinite(Date.parse(state.activatedAt)) ||
        (state.expiresAt !== null && !Number.isFinite(Date.parse(state.expiresAt))) ||
        !Number.isFinite(Date.parse(state.lastSeenAt)) ||
        !Array.isArray(state.redeemedCodes) ||
        !state.redeemedCodes.every((item) =>
          item &&
          typeof item.codeId === 'string' &&
          Number.isFinite(Date.parse(item.redeemedAt)) &&
          Number.isSafeInteger(item.daysAdded) &&
          LICENSE_TYPES.has(item.licenseType)
        )
      ) {
        throw new Error('invalid license data');
      }
      return state;
    } catch {
      throw licenseError('LICENSE_DATA_TAMPERED');
    }
  }

  async _readState() {
    try {
      return this._decrypt(await fsp.readFile(this.filePath, 'utf8'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async _writeState(state) {
    const directory = path.dirname(this.filePath);
    await fsp.mkdir(directory, { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    await fsp.writeFile(tempPath, this._encrypt(state), { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(tempPath, this.filePath);
  }

  _status(state, now) {
    const base = {
      licensee: state.licensee,
      licenseType: state.licenseType,
      expiresAt: state.expiresAt,
      daysRemaining: null,
      showRenewalReminder: false
    };
    if (state.expiresAt === null) {
      return { ...base, status: 'active', canGenerateGallery: true };
    }

    const expiry = Date.parse(state.expiresAt);
    if (now < expiry) {
      const daysRemaining = Math.ceil((expiry - now) / DAY_MS);
      const expiring = daysRemaining <= 30;
      return {
        ...base,
        status: expiring ? 'expiring_soon' : 'active',
        canGenerateGallery: true,
        showRenewalReminder: expiring,
        daysRemaining
      };
    }
    const elapsed = now - expiry;
    const daysRemaining = -Math.ceil(elapsed / DAY_MS);
    const inGrace = elapsed <= 7 * DAY_MS;
    return {
      ...base,
      status: inGrace ? 'grace_period' : 'expired',
      canGenerateGallery: inGrace,
      showRenewalReminder: inGrace,
      daysRemaining
    };
  }

  async getLicenseStatus() {
    let state;
    try {
      state = await this._readState();
    } catch (err) {
      if (err && err.code === 'LICENSE_DATA_TAMPERED') {
        return {
          status: 'tampered',
          canGenerateGallery: false,
          showRenewalReminder: false,
          licensee: null,
          licenseType: null,
          expiresAt: null,
          daysRemaining: null
        };
      }
      throw err;
    }
    if (!state) {
      return {
        status: 'unlicensed',
        canGenerateGallery: false,
        showRenewalReminder: false,
        licensee: null,
        licenseType: null,
        expiresAt: null,
        daysRemaining: null
      };
    }

    const now = this.now();
    const lastSeen = Date.parse(state.lastSeenAt);
    if (now < lastSeen - DAY_MS) {
      return { ...this._status(state, now), status: 'clock_rollback', canGenerateGallery: false };
    }
    state.lastSeenAt = new Date(Math.max(now, lastSeen)).toISOString();
    await this._writeState(state);
    return this._status(state, now);
  }

  async activateLicenseCode(codeString) {
    if (!this.publicKey) throw licenseError('LICENSE_KEY_NOT_CONFIGURED');
    const payload = parseLicenseCode(codeString, this.publicKey);
    const now = this.now();
    let current = null;
    try {
      current = await this._readState();
    } catch (err) {
      if (!err || err.code !== 'LICENSE_DATA_TAMPERED') throw err;
    }
    if (current && current.redeemedCodes.some((entry) => entry.codeId === payload.codeId)) {
      throw licenseError('CODE_ALREADY_REDEEMED');
    }

    const hasUnexpired = current &&
      (current.expiresAt === null || Date.parse(current.expiresAt) > now);
    let expiresAt = null;
    if (payload.type !== 'perpetual') {
      const start = hasUnexpired && current.expiresAt !== null ? Date.parse(current.expiresAt) : now;
      expiresAt = new Date(start + payload.days * DAY_MS).toISOString();
    }
    const state = {
      version: 1,
      licensee: payload.licensee,
      licenseType: payload.type,
      activatedAt: current ? current.activatedAt : new Date(now).toISOString(),
      expiresAt,
      lastSeenAt: new Date(now).toISOString(),
      redeemedCodes: current ? current.redeemedCodes : []
    };
    state.redeemedCodes.push({
      codeId: payload.codeId,
      redeemedAt: new Date(now).toISOString(),
      daysAdded: payload.days,
      licenseType: payload.type
    });
    await this._writeState(state);
    return this._status(state, now);
  }
}

module.exports = { LicenseManager, PUBLIC_KEY_PEM, deriveMachineKey };
