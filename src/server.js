"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const Database = require("better-sqlite3");

const ROOT = path.resolve(__dirname, "..");
const PUBLIC_ROOT = path.join(ROOT, "public");
const MAX_BODY_BYTES = 16 * 1024;
const ROOM_FACTORS = Object.freeze({ standard: 1, deluxe: 1.35, suite: 1.8, villa: 2.8 });
const ALLOWED_EXPERIENCES = new Set(["stay"]);
const ALLOWED_METHODS = new Set(["pix", "credit", "boleto", "debit"]);
const CURRENCY_RATES = Object.freeze({
  BRL: 1, USD: 0.18, EUR: 0.17, GBP: 0.14, JPY: 27.5,
  AED: 0.66, CNY: 1.31, CHF: 0.16, CAD: 0.25, AUD: 0.28,
  INR: 15.1, SAR: 0.68
});
const AUTH_SESSION_COOKIE = "lhorizon_session";
const AUTH_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_HASH_OPTIONS = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const PASSWORD_HASH_BYTES = 64;
const DUMMY_PASSWORD_SALT = Buffer.alloc(16, 42);
const MIME_TYPES = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp"
});

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function isValidTaxId(value, type) {
  if (typeof value !== "string" || !/^[\d.\-/\s]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, "");
  const isCompany = type === "company";

  if (isCompany) {
    if (digits.length !== 14 || /^(\d)\1+$/.test(digits)) return false;
    const calculateDigit = (slice, weights) => {
      const sum = slice.split("").reduce((total, digit, index) => total + Number(digit) * weights[index], 0);
      const remainder = sum % 11;
      return remainder < 2 ? 0 : 11 - remainder;
    };
    const first = calculateDigit(digits.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const second = calculateDigit(digits.slice(0, 12) + first, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    return digits.endsWith(String(first) + second);
  }

  if (type !== "individual" || digits.length !== 11) return false;
  return !/^(\d)\1+$/.test(digits);
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function getReservation(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "INVALID_REQUEST", "Os dados enviados são inválidos.");
  }
  if (input.experience !== undefined && !ALLOWED_EXPERIENCES.has(input.experience)) {
    throw new HttpError(422, "EXPERIENCE_UNAVAILABLE", "Esta experiência ainda não possui preço configurado para cobrança online.");
  }
  if (!validDate(input.checkin) || !validDate(input.checkout) || input.checkout <= input.checkin) {
    throw new HttpError(422, "INVALID_DATES", "Informe datas válidas e um check-out posterior ao check-in.");
  }
  if (input.checkin < new Date().toISOString().slice(0, 10)) {
    throw new HttpError(422, "INVALID_DATES", "O check-in não pode ser anterior à data de hoje.");
  }
  if (input.birthDate !== undefined) {
    if (!validDate(input.birthDate) || input.birthDate < "1900-01-01" ||
        input.birthDate > new Date().toISOString().slice(0, 10)) {
      throw new HttpError(422, "INVALID_BIRTH_DATE", "Informe uma data de nascimento válida.");
    }
  }
  if (input.identityDocument !== undefined && typeof input.identityDocument !== "string") {
    throw new HttpError(422, "INVALID_DOCUMENT", "Selecione um tipo de documento válido.");
  }
  const nights = (Date.parse(`${input.checkout}T00:00:00Z`) - Date.parse(`${input.checkin}T00:00:00Z`)) / 86400000;
  if (nights > 90) throw new HttpError(422, "INVALID_DATES", "A estadia não pode exceder 90 noites.");

  const guests = Number(input.guests);
  if (!Number.isInteger(guests) || guests < 1 || guests > 5) {
    throw new HttpError(422, "INVALID_GUESTS", "O número de hóspedes deve estar entre 1 e 5.");
  }
  if (typeof input.room !== "string" || !Object.hasOwn(ROOM_FACTORS, input.room)) {
    throw new HttpError(422, "INVALID_ROOM", "Selecione uma acomodação válida.");
  }
  const basePerNight = 2450 * ROOM_FACTORS[input.room] * (guests > 2 ? 1 + (guests - 2) * 0.18 : 1);
  const amount = Math.round(basePerNight * nights * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    throw new HttpError(422, "INVALID_AMOUNT", "Não foi possível calcular o valor desta estadia.");
  }

  return { checkin: input.checkin, checkout: input.checkout, guests, nights, room: input.room, amount };
}

function getPayer(input) {
  if (typeof input.name !== "string") {
    throw new HttpError(422, "INVALID_NAME", "Informe o nome completo do pagador.");
  }
  const name = input.name.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 120 ||
      !/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(name)) {
    throw new HttpError(422, "INVALID_NAME", "Informe um nome válido com até 120 caracteres.");
  }
  if (input.customerType !== "individual" && input.customerType !== "company") {
    throw new HttpError(422, "INVALID_CUSTOMER_TYPE", "Selecione pessoa física ou pessoa jurídica.");
  }
  if (!isValidTaxId(input.taxId, input.customerType)) {
    throw new HttpError(422, "INVALID_TAX_ID", `Informe um ${input.customerType === "company" ? "CNPJ" : "CPF"} válido.`);
  }

  const payer = { name, taxId: input.taxId.replace(/\D/g, "") };
  if (input.postalCode !== undefined && input.postalCode !== "") {
    if (typeof input.postalCode !== "string" || !/^\d{5}-?\d{3}$/.test(input.postalCode)) {
      throw new HttpError(422, "INVALID_POSTAL_CODE", "Informe um CEP válido.");
    }
    payer.postalCode = input.postalCode.replace(/\D/g, "");
  }
  if (input.addressNumber !== undefined && input.addressNumber !== "") {
    if (typeof input.addressNumber !== "string" || !/^[\p{L}\d -]{1,10}$/u.test(input.addressNumber.trim())) {
      throw new HttpError(422, "INVALID_ADDRESS_NUMBER", "Informe um número de endereço válido.");
    }
    payer.addressNumber = input.addressNumber.trim();
  }
  return payer;
}

function isValidCardNumber(value) {
  if (typeof value !== "string" || !/^[\d -]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let doubleDigit = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (doubleDigit) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 === 0;
}

function getCreditCard(input, taxId) {
  if (!isValidCardNumber(input.cardNumber)) {
    throw new HttpError(422, "INVALID_CARD_NUMBER", "Informe um número de cartão válido.");
  }
  if (typeof input.cardHolderName !== "string") {
    throw new HttpError(422, "INVALID_CARDHOLDER_NAME", "Informe o nome impresso no cartão.");
  }
  const holderName = input.cardHolderName.trim().replace(/\s+/g, " ");
  if (holderName.length < 2 || holderName.length > 120 ||
      !/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(holderName)) {
    throw new HttpError(422, "INVALID_CARDHOLDER_NAME", "Informe um nome válido para o titular do cartão.");
  }
  if (typeof input.cardExpiry !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.cardExpiry)) {
    throw new HttpError(422, "INVALID_CARD_EXPIRY", "Informe uma validade de cartão válida.");
  }
  const [expiryYear, expiryMonth] = input.cardExpiry.split("-");
  const currentMonth = new Date().toISOString().slice(0, 7);
  if (input.cardExpiry < currentMonth) {
    throw new HttpError(422, "INVALID_CARD_EXPIRY", "O cartão está vencido.");
  }
  if (typeof input.cardCvv !== "string" || !/^\d{3,4}$/.test(input.cardCvv)) {
    throw new HttpError(422, "INVALID_CARD_CVV", "Informe um CVV válido.");
  }
  if (typeof input.cardholderEmail !== "string" ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(input.cardholderEmail.trim()) ||
      input.cardholderEmail.length > 120) {
    throw new HttpError(422, "INVALID_CARDHOLDER_EMAIL", "Informe um e-mail válido para o titular.");
  }
  const phone = typeof input.cardholderPhone === "string" ? input.cardholderPhone.replace(/\D/g, "") : "";
  if (!/^\d{10,11}$/.test(phone)) {
    throw new HttpError(422, "INVALID_CARDHOLDER_PHONE", "Informe um telefone válido para o titular.");
  }
  const postalCode = typeof input.cardholderPostalCode === "string"
    ? input.cardholderPostalCode.replace(/\D/g, "")
    : "";
  if (!/^\d{8}$/.test(postalCode)) {
    throw new HttpError(422, "INVALID_CARDHOLDER_POSTAL_CODE", "Informe um CEP válido para o titular.");
  }
  if (typeof input.cardholderAddressNumber !== "string" ||
      !/^[\p{L}\d -]{1,10}$/u.test(input.cardholderAddressNumber.trim())) {
    throw new HttpError(422, "INVALID_CARDHOLDER_ADDRESS", "Informe o número do endereço do titular.");
  }

  return {
    card: {
      holderName,
      number: input.cardNumber.replace(/\D/g, ""),
      expiryMonth,
      expiryYear,
      ccv: input.cardCvv
    },
    holder: {
      name: holderName,
      email: input.cardholderEmail.trim(),
      cpfCnpj: taxId,
      postalCode,
      addressNumber: input.cardholderAddressNumber.trim(),
      phone
    }
  };
}

function getClientIp(req, env) {
  const peerIp = req.socket.remoteAddress || "";
  const trustedProxies = new Set((env.TRUSTED_PROXY_IPS || "").split(",").map(value => value.trim()).filter(Boolean));
  if (trustedProxies.has(peerIp)) {
    const forwardedFor = req.headers["x-forwarded-for"];
    if (typeof forwardedFor === "string") {
      const candidates = forwardedFor.split(",").map(value => value.trim());
      const candidate = candidates[candidates.length - 1];
      if (net.isIP(candidate)) return candidate;
    }
  }
  if (!net.isIP(peerIp)) {
    throw new HttpError(400, "CLIENT_IP_UNAVAILABLE", "Não foi possível identificar a origem da solicitação.");
  }
  return peerIp;
}

function isSecureRequest(req, env) {
  if (req.socket.encrypted) return true;
  const peerIp = req.socket.remoteAddress || "";
  const trustedProxies = new Set((env.TRUSTED_PROXY_IPS || "").split(",").map(value => value.trim()).filter(Boolean));
  if (!trustedProxies.has(peerIp)) return false;
  const forwardedProto = req.headers["x-forwarded-proto"];
  return typeof forwardedProto === "string" &&
    forwardedProto.split(",").at(-1)?.trim().toLowerCase() === "https";
}

function getAsaasConfig(env) {
  const apiKey = env.ASAAS_API_KEY?.trim();
  if (!apiKey) throw new HttpError(503, "PAYMENTS_NOT_CONFIGURED", "O gateway de pagamentos ainda não está configurado.");
  const environment = env.ASAAS_ENV || "sandbox";
  if (environment !== "sandbox" && environment !== "production") {
    throw new HttpError(503, "PAYMENTS_NOT_CONFIGURED", "A configuração do gateway de pagamentos é inválida.");
  }
  return {
    apiKey,
    baseUrl: environment === "production" ? "https://api.asaas.com/v3" : "https://api-sandbox.asaas.com/v3"
  };
}

function getRequestOrigin(req, env) {
  const originHeader = req.headers.origin;
  if (!originHeader || originHeader === "null") {
    throw new HttpError(403, "ORIGIN_REJECTED", "A origem da solicitação não foi autorizada.");
  }
  let origin;
  try {
    origin = new URL(originHeader);
  } catch {
    throw new HttpError(403, "ORIGIN_REJECTED", "A origem da solicitação não foi autorizada.");
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") {
    throw new HttpError(403, "ORIGIN_REJECTED", "A origem da solicitação não foi autorizada.");
  }
  if (env.NODE_ENV === "production" &&
      (origin.protocol !== "https:" || !isSecureRequest(req, env))) {
    throw new HttpError(403, "HTTPS_REQUIRED", "Pagamentos exigem uma conexão HTTPS segura.");
  }

  if (env.APP_BASE_URL) {
    let configuredOrigin;
    try {
      configuredOrigin = new URL(env.APP_BASE_URL).origin;
    } catch {
      throw new HttpError(503, "SERVER_CONFIGURATION", "A URL pública do site está configurada incorretamente.");
    }
    if (origin.origin !== configuredOrigin) {
      throw new HttpError(403, "ORIGIN_REJECTED", "A origem da solicitação não foi autorizada.");
    }
    if (env.NODE_ENV === "production" && new URL(env.APP_BASE_URL).protocol !== "https:") {
      throw new HttpError(503, "SERVER_CONFIGURATION", "A URL pública do site deve usar HTTPS em produção.");
    }
  } else if (env.NODE_ENV === "production" || origin.host !== req.headers.host || origin.protocol !== "http:") {
    throw new HttpError(403, "ORIGIN_REJECTED", "A origem da solicitação não foi autorizada.");
  }
  return origin.origin;
}

function setSecurityHeaders(res, scriptHash, production = false) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (production) res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (production) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  const csp = [
    "default-src 'self'",
    `script-src 'self' '${scriptHash}'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: https:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ];
  if (production) csp.push("frame-ancestors 'none'");
  res.setHeader("Content-Security-Policy", csp.join("; "));
}

function createRateLimiter({ windowMs = 60000, maxRequests = 8, now = Date.now } = {}) {
  const clients = new Map();
  return address => {
    const currentTime = now();
    const entry = clients.get(address);
    if (!entry || currentTime - entry.startedAt >= windowMs) {
      clients.set(address, { startedAt: currentTime, count: 1 });
      return true;
    }
    if (entry.count >= maxRequests) return false;
    entry.count += 1;
    return true;
  };
}

function createAuthDatabase(env) {
  const configuredPath = env.AUTH_DB_PATH || path.join("data", "accounts.sqlite");
  const dbPath = configuredPath === ":memory:" ? configuredPath : path.resolve(ROOT, configuredPath);
  if (dbPath !== ":memory:") {
    fsSync.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  let masterKey;
  if (env.ACCOUNT_ENCRYPTION_KEY !== undefined) {
    if (!/^[\da-fA-F]{64}$/.test(env.ACCOUNT_ENCRYPTION_KEY)) {
      throw new Error("ACCOUNT_ENCRYPTION_KEY must be 64 hexadecimal characters.");
    }
    masterKey = Buffer.from(env.ACCOUNT_ENCRYPTION_KEY, "hex");
  } else if (env.NODE_ENV === "production") {
    throw new Error("ACCOUNT_ENCRYPTION_KEY must be configured in production.");
  } else if (dbPath === ":memory:") {
    masterKey = Buffer.alloc(32, 7);
  } else {
    const keyPath = path.join(path.dirname(dbPath), ".account-key");
    try {
      masterKey = fsSync.readFileSync(keyPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      masterKey = crypto.randomBytes(32);
      try {
        fsSync.writeFileSync(keyPath, masterKey, { flag: "wx", mode: 0o600 });
      } catch (writeError) {
        if (writeError.code !== "EEXIST") throw writeError;
        masterKey = fsSync.readFileSync(keyPath);
      }
    }
    if (masterKey.length !== 32) throw new Error("The account encryption key file is invalid.");
    fsSync.chmodSync(keyPath, 0o600);
  }
  const encryptionKey = Buffer.from(crypto.hkdfSync(
    "sha256", masterKey, Buffer.from("lhorizon"), Buffer.from("account pii encryption"), 32
  ));
  const lookupKey = Buffer.from(crypto.hkdfSync(
    "sha256", masterKey, Buffer.from("lhorizon"), Buffer.from("account email lookup"), 32
  ));
  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      encrypted_name BLOB NOT NULL,
      encrypted_email BLOB NOT NULL,
      email_lookup TEXT NOT NULL UNIQUE,
      password_hash BLOB NOT NULL,
      password_salt BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);
  `);
  if (dbPath !== ":memory:") fsSync.chmodSync(dbPath, 0o600);
  const dummyPasswordHash = crypto.scryptSync(
    "not-a-valid-account-password",
    DUMMY_PASSWORD_SALT,
    PASSWORD_HASH_BYTES,
    PASSWORD_HASH_OPTIONS
  );
  return { db, dummyPasswordHash, encryptionKey, lookupKey };
}

function encryptAccountField(value, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function decryptAccountField(value, key) {
  const buffer = Buffer.from(value);
  if (buffer.length < 29) throw new Error("Encrypted account data is invalid.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, buffer.subarray(0, 12));
  decipher.setAuthTag(buffer.subarray(12, 28));
  return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString("utf8");
}

function getEmailLookup(email, key) {
  return crypto.createHmac("sha256", key).update(email).digest("hex");
}

function getPublicUser(row, encryptionKey) {
  return {
    id: row.id,
    name: decryptAccountField(row.encrypted_name, encryptionKey),
    email: decryptAccountField(row.encrypted_email, encryptionKey)
  };
}

function hashPassword(password, salt = crypto.randomBytes(16)) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, PASSWORD_HASH_BYTES, PASSWORD_HASH_OPTIONS, (error, derivedKey) => {
      if (error) reject(error);
      else resolve({ salt, hash: derivedKey });
    });
  });
}

function normalizeAccountInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "INVALID_REQUEST", "Os dados enviados são inválidos.");
  }
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 120 || !/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(name)) {
    throw new HttpError(422, "INVALID_NAME", "Informe um nome válido com até 120 caracteres.");
  }
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    throw new HttpError(422, "INVALID_EMAIL", "Informe um e-mail válido.");
  }
  if (typeof input.password !== "string" ||
      Array.from(input.password).length < 12 ||
      Array.from(input.password).length > 128 ||
      input.password.includes("\u0000")) {
    throw new HttpError(422, "INVALID_PASSWORD", "A senha deve ter entre 12 e 128 caracteres.");
  }
  return { name, email, password: input.password };
}

function getSessionToken(req) {
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader !== "string") return "";
  const cookie = cookieHeader.split(";").map(value => value.trim())
    .find(value => value.startsWith(`${AUTH_SESSION_COOKIE}=`));
  return cookie ? cookie.slice(AUTH_SESSION_COOKIE.length + 1) : "";
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function setSessionCookie(res, token, production) {
  res.setHeader("Set-Cookie", [
    `${AUTH_SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.floor(AUTH_SESSION_TTL_MS / 1000)}`,
    ...(production ? ["Secure"] : [])
  ].join("; "));
}

function clearSessionCookie(res, production) {
  res.setHeader("Set-Cookie", [
    `${AUTH_SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
    ...(production ? ["Secure"] : [])
  ].join("; "));
}

function getAuthenticatedUser(db, req, encryptionKey) {
  const token = getSessionToken(req);
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const tokenHash = hashSessionToken(token);
  const session = db.prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?").get(tokenHash);
  if (!session) return null;
  if (session.expires_at <= Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  const user = db.prepare("SELECT id, encrypted_name, encrypted_email FROM users WHERE id = ?").get(session.user_id);
  return user ? getPublicUser(user, encryptionKey) : null;
}

function createAuthSession(db, user, res, production) {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashSessionToken(token);
  const expiresAt = Date.now() + AUTH_SESSION_TTL_MS;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(tokenHash, user.id, expiresAt);
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
  setSessionCookie(res, token, production);
  sendJson(res, 200, { user: { id: user.id, name: user.name, email: user.email } });
}

async function readJsonBody(req) {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
    throw new HttpError(415, "UNSUPPORTED_CONTENT_TYPE", "A solicitação deve usar JSON.");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new HttpError(413, "REQUEST_TOO_LARGE", "A solicitação excede o tamanho permitido.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "INVALID_JSON", "O conteúdo enviado não é JSON válido.");
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": "application/json; charset=utf-8"
  });
  res.end(body);
}

async function asaasRequest(config, fetchImpl, method, endpoint, body, timeoutMs = 15000) {
  let response;
  try {
    response = await fetchImpl(`${config.baseUrl}${endpoint}`, {
      method,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        access_token: config.apiKey
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new HttpError(
      502,
      "PAYMENT_PROVIDER_UNAVAILABLE",
      body?.billingType === "CREDIT_CARD"
        ? "Não foi possível confirmar a resposta da cobrança. Verifique no Asaas antes de tentar novamente."
        : "Não foi possível conectar ao gateway. Tente novamente."
    );
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new HttpError(502, "PAYMENT_PROVIDER_ERROR", "O gateway retornou uma resposta inválida.");
  }
  if (!response.ok) {
    console.warn("Asaas request failed with status", response.status);
    throw new HttpError(502, "PAYMENT_PROVIDER_ERROR", "O gateway não aceitou a solicitação. Confira os dados e tente novamente.");
  }
  return result;
}

function getPaymentId(payment) {
  if (typeof payment?.id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(payment.id)) {
    throw new HttpError(502, "PAYMENT_PROVIDER_ERROR", "O gateway não retornou uma cobrança válida.");
  }
  return payment.id;
}

function safeProviderUrl(value, allowedHosts) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && allowedHosts.has(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

function createServer({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const allowedHosts = new Set(["asaas.com", "www.asaas.com", "sandbox.asaas.com"]);
  const { db: authDb, dummyPasswordHash, encryptionKey, lookupKey } = createAuthDatabase(env);
  const isAllowedPaymentRequest = createRateLimiter({
    maxRequests: env.NODE_ENV === "test" ? 1000 : 8
  });
  const isAllowedAuthRequest = createRateLimiter({
    maxRequests: env.NODE_ENV === "test" ? 1000 : 6
  });
  let scriptHashPromise;

  const server = http.createServer(async (req, res) => {
    if (req.url?.startsWith("/api/")) {
      setSecurityHeaders(res, "none", env.NODE_ENV === "production");
      try {
        const pathname = new URL(req.url, "http://localhost").pathname;
        const authRoutes = ["/api/auth/me", "/api/auth/register", "/api/auth/login", "/api/auth/logout"];
        if (authRoutes.includes(pathname)) {
          if (pathname === "/api/auth/me" && req.method === "GET") {
            sendJson(res, 200, {
              user: getAuthenticatedUser(authDb, req, encryptionKey)
            });
            return;
          }
          if (req.method !== "POST" || pathname === "/api/auth/me") {
            throw new HttpError(405, "METHOD_NOT_ALLOWED", "Método não permitido.");
          }
          getRequestOrigin(req, env);
          const address = req.socket.remoteAddress || "unknown";
          if (!isAllowedAuthRequest(address)) {
            throw new HttpError(429, "RATE_LIMITED", "Muitas tentativas. Aguarde um momento e tente novamente.");
          }
          const input = await readJsonBody(req);
          if (pathname === "/api/auth/register") {
            const account = normalizeAccountInput(input);
            const emailLookup = getEmailLookup(account.email, lookupKey);
            if (authDb.prepare("SELECT 1 FROM users WHERE email_lookup = ?").get(emailLookup)) {
              throw new HttpError(409, "EMAIL_ALREADY_REGISTERED", "Não foi possível criar a conta com esse e-mail.");
            }
            const { salt, hash } = await hashPassword(account.password);
            let result;
            try {
              result = authDb.prepare(
                "INSERT INTO users (encrypted_name, encrypted_email, email_lookup, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)"
              ).run(
                encryptAccountField(account.name, encryptionKey),
                encryptAccountField(account.email, encryptionKey),
                emailLookup,
                hash,
                salt,
                Date.now()
              );
            } catch (error) {
              if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
                throw new HttpError(409, "EMAIL_ALREADY_REGISTERED", "Não foi possível criar a conta com esse e-mail.");
              }
              throw error;
            }
            const user = { id: Number(result.lastInsertRowid), name: account.name, email: account.email };
            createAuthSession(authDb, user, res, env.NODE_ENV === "production");
            return;
          }
          if (pathname === "/api/auth/login") {
            if (!input || typeof input !== "object" || Array.isArray(input) ||
                typeof input.email !== "string" || input.email.length > 254 ||
                typeof input.password !== "string" || Array.from(input.password).length > 128) {
              throw new HttpError(422, "INVALID_CREDENTIALS", "Informe seu e-mail e senha.");
            }
            const email = input.email.trim().toLowerCase();
            const record = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)
              ? authDb.prepare(
                  "SELECT id, encrypted_name, encrypted_email, password_hash, password_salt FROM users WHERE email_lookup = ?"
                ).get(getEmailLookup(email, lookupKey))
              : null;
            const storedHash = record ? Buffer.from(record.password_hash) : dummyPasswordHash;
            const storedSalt = record ? Buffer.from(record.password_salt) : DUMMY_PASSWORD_SALT;
            const { hash } = await hashPassword(input.password, storedSalt);
            if (!record || hash.length !== storedHash.length || !crypto.timingSafeEqual(hash, storedHash)) {
              throw new HttpError(401, "INVALID_LOGIN", "E-mail ou senha incorretos.");
            }
            const user = getPublicUser(record, encryptionKey);
            createAuthSession(authDb, user, res, env.NODE_ENV === "production");
            return;
          }
          const token = getSessionToken(req);
          if (token) authDb.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashSessionToken(token));
          clearSessionCookie(res, env.NODE_ENV === "production");
          sendJson(res, 200, { ok: true });
          return;
        }
        if (req.method !== "POST" || !["/api/quote", "/api/payments"].includes(pathname)) {
          throw new HttpError(404, "NOT_FOUND", "Rota não encontrada.");
        }
        const origin = getRequestOrigin(req, env);
        const address = req.socket.remoteAddress || "unknown";
        if (!isAllowedPaymentRequest(address)) {
          throw new HttpError(429, "RATE_LIMITED", "Muitas solicitações. Aguarde um momento e tente novamente.");
        }
        const input = await readJsonBody(req);
        const reservation = getReservation(input);

        if (req.url.startsWith("/api/quote")) {
          const currency = typeof input.currency === "string" && Object.hasOwn(CURRENCY_RATES, input.currency)
            ? input.currency
            : "BRL";
          const amount = currency === "BRL"
            ? reservation.amount
            : Math.round(reservation.amount * CURRENCY_RATES[currency] * 100) / 100;
          sendJson(res, 200, { amount, currency, nights: reservation.nights });
          return;
        }
        if (input.method === "debit") {
          throw new HttpError(422, "DEBIT_UNAVAILABLE", "Cartão de débito não está disponível pelo gateway configurado. Selecione Pix, cartão de crédito ou boleto.");
        }
        if (!ALLOWED_METHODS.has(input.method)) {
          throw new HttpError(422, "INVALID_PAYMENT_METHOD", "Selecione uma forma de pagamento disponível.");
        }

        const payer = getPayer(input);
        if (input.method === "credit" && input.creditAuthorization !== true) {
          throw new HttpError(422, "PAYMENT_NOT_AUTHORIZED", "Confirme a autorização para processar o pagamento.");
        }
        const cardDetails = input.method === "credit" ? getCreditCard(input, payer.taxId) : null;
        const clientIp = cardDetails ? getClientIp(req, env) : null;
        const config = getAsaasConfig(env);
        const customer = await asaasRequest(config, fetchImpl, "POST", "/customers", {
          name: payer.name,
          cpfCnpj: payer.taxId,
          ...(cardDetails ? {
            email: cardDetails.holder.email,
            phone: cardDetails.holder.phone,
            postalCode: cardDetails.holder.postalCode,
            addressNumber: cardDetails.holder.addressNumber
          } : {
            ...(payer.postalCode ? { postalCode: payer.postalCode } : {}),
            ...(payer.addressNumber ? { addressNumber: payer.addressNumber } : {})
          })
        });
        if (typeof customer?.id !== "string" || !/^cus_[A-Za-z0-9_-]{1,100}$/.test(customer.id)) {
          throw new HttpError(502, "PAYMENT_PROVIDER_ERROR", "O gateway não retornou um cadastro válido.");
        }

        const dueDate = new Date();
        dueDate.setUTCDate(dueDate.getUTCDate() + (input.method === "boleto" ? 3 : 1));
        const dueDateText = dueDate.toISOString().slice(0, 10);
        const description = `L'Horizon hospedagem ${reservation.checkin} a ${reservation.checkout}`;

        if (input.method === "credit") {
          const payment = await asaasRequest(config, fetchImpl, "POST", "/payments", {
            billingType: "CREDIT_CARD",
            customer: customer.id,
            externalReference: crypto.randomUUID(),
            dueDate: dueDateText,
            description,
            value: reservation.amount,
            creditCard: cardDetails.card,
            creditCardHolderInfo: cardDetails.holder,
            remoteIp: clientIp
          }, 60000);
          getPaymentId(payment);
          const paymentStatus = typeof payment.status === "string" && /^[A-Z_]{1,50}$/.test(payment.status)
            ? payment.status
            : "PENDING";
          sendJson(res, 200, {
            amount: reservation.amount,
            currency: "BRL",
            paymentStatus
          });
          return;
        }

        const billingType = input.method === "pix" ? "PIX" : "BOLETO";
        const payment = await asaasRequest(config, fetchImpl, "POST", "/payments", {
          billingType,
          customer: customer.id,
          dueDate: dueDateText,
          description,
          externalReference: crypto.randomUUID(),
          value: reservation.amount
        });
        const paymentId = getPaymentId(payment);
        if (input.method === "pix") {
          const pix = await asaasRequest(config, fetchImpl, "GET", `/payments/${encodeURIComponent(paymentId)}/pixQrCode`);
          if (typeof pix?.encodedImage !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(pix.encodedImage) ||
              typeof pix?.payload !== "string" || pix.payload.length > 2048 || /[\u0000-\u001f]/.test(pix.payload)) {
            throw new HttpError(502, "PAYMENT_PROVIDER_ERROR", "O gateway não retornou um Pix válido.");
          }
          sendJson(res, 200, {
            amount: reservation.amount,
            currency: "BRL",
            dueDate: pix.expirationDate || dueDateText,
            qrCodeDataUrl: `data:image/png;base64,${pix.encodedImage}`,
            copyPaste: pix.payload
          });
          return;
        }

        const identification = await asaasRequest(config, fetchImpl, "GET", `/payments/${encodeURIComponent(paymentId)}/identificationField`);
        const boletoUrl = safeProviderUrl(payment.bankSlipUrl, allowedHosts) || safeProviderUrl(payment.invoiceUrl, allowedHosts);
        if (!boletoUrl) throw new HttpError(502, "PAYMENT_PROVIDER_ERROR", "O gateway não retornou um link de boleto válido.");
        sendJson(res, 200, {
          amount: reservation.amount,
          currency: "BRL",
          dueDate: payment.dueDate || dueDateText,
          boletoUrl,
          identificationField: typeof identification?.identificationField === "string"
            ? identification.identificationField.slice(0, 100)
            : ""
        });
      } catch (error) {
        if (error instanceof HttpError) {
          sendJson(res, error.status, { error: { code: error.code, message: error.message } });
          return;
        }
        console.error("Request processing failed", error instanceof Error ? error.name : "UnknownError");
        sendJson(res, 500, { error: { code: "INTERNAL_ERROR", message: "Não foi possível processar a solicitação. Tente novamente." } });
      }
      return;
    }

    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "Método não permitido.");
      }
      let pathname;
      try {
        pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      } catch {
        throw new HttpError(400, "INVALID_PATH", "Caminho inválido.");
      }
      const requestedPath = pathname === "/" ? "/index.html" : pathname;
      const filePath = path.resolve(PUBLIC_ROOT, `.${requestedPath}`);
      if (filePath !== PUBLIC_ROOT && !filePath.startsWith(`${PUBLIC_ROOT}${path.sep}`)) {
        throw new HttpError(404, "NOT_FOUND", "Arquivo não encontrado.");
      }
      const contents = await fs.readFile(filePath);
      const extension = path.extname(filePath).toLowerCase();
      if (extension === ".html") {
        if (!scriptHashPromise) {
          scriptHashPromise = fs.readFile(path.join(PUBLIC_ROOT, "index.html"), "utf8").then(html => {
            const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/);
            return crypto.createHash("sha256").update(inlineScript?.[1] || "").digest("base64");
          });
        }
        const hash = await scriptHashPromise;
        setSecurityHeaders(res, `sha256-${hash}`, env.NODE_ENV === "production");
      } else {
        setSecurityHeaders(res, "none", env.NODE_ENV === "production");
      }
      res.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Length": contents.length,
        "Content-Type": MIME_TYPES[extension] || "application/octet-stream"
      });
      res.end(req.method === "HEAD" ? undefined : contents);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error.code === "ENOENT" ? 404 : 500;
      const message = error instanceof HttpError ? error.message : status === 404 ? "Arquivo não encontrado." : "Não foi possível servir a página.";
      const body = Buffer.from(message);
      setSecurityHeaders(res, "none", env.NODE_ENV === "production");
      res.writeHead(status, {
        "Cache-Control": "no-store",
        "Content-Length": body.length,
        "Content-Type": "text/plain; charset=utf-8"
      });
      res.end(req.method === "HEAD" ? undefined : body);
    }
  });
  server.on("close", () => authDb.close());
  return server;
}

if (require.main === module) {
  if (process.env.NODE_ENV === "production" && (!process.env.APP_BASE_URL || !process.env.APP_BASE_URL.startsWith("https://"))) {
    console.error("APP_BASE_URL deve ser configurada com HTTPS em produção.");
    process.exitCode = 1;
  } else {
    const port = Number(process.env.PORT || 3000);
    const host = process.env.HOST || "0.0.0.0";
    createServer().listen(port, host, () => {
      console.log(`L'Horizon server listening on http://${host}:${port}`);
    });
  }
}

module.exports = { createServer, getReservation, getPayer, isValidTaxId, isValidCardNumber };
