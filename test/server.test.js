"use strict";

const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { createServer, getReservation, getPayer, isValidTaxId, isValidCardNumber } = require("../server");

const reservation = {
  checkin: "2027-05-01",
  checkout: "2027-05-02",
  guests: "2",
  room: "suite",
  experience: "stay"
};
const payer = { name: "Pessoa Teste", customerType: "individual", taxId: "529.982.247-25" };

function providerResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function createProviderMock() {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const parsedUrl = new URL(url);
    calls.push({ path: parsedUrl.pathname, method: options.method, body: options.body && JSON.parse(options.body) });
    if (parsedUrl.pathname === "/v3/customers") return providerResponse({ id: "cus_test123" });
    if (parsedUrl.pathname === "/v3/payments" && options.method === "POST") {
      return providerResponse({
        id: options.body && JSON.parse(options.body).billingType === "CREDIT_CARD" ? "pay_credit123" : "pay_test123",
        status: options.body && JSON.parse(options.body).billingType === "CREDIT_CARD" ? "CONFIRMED" : "PENDING",
        dueDate: "2027-05-04",
        bankSlipUrl: "https://sandbox.asaas.com/b/pdf/test",
        invoiceUrl: "https://sandbox.asaas.com/i/test"
      });
    }
    if (parsedUrl.pathname.endsWith("/pixQrCode")) {
      return providerResponse({ encodedImage: "aGVsbG8=", payload: "pix-copy-code", expirationDate: "2027-05-02" });
    }
    if (parsedUrl.pathname.endsWith("/identificationField")) {
      return providerResponse({ identificationField: "12345.67890 12345.678901 12345.678901 1 12345678901234" });
    }
    return providerResponse({}, 404);
  };
  return { fetchImpl, calls };
}

let server;
let origin;
let provider;

before(async () => {
  provider = createProviderMock();
  server = createServer({
    env: { NODE_ENV: "test", AUTH_DB_PATH: ":memory:", ASAAS_ENV: "sandbox", ASAAS_API_KEY: "test-key" },
    fetchImpl: provider.fetchImpl
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

async function post(path, body, requestOrigin = origin, cookie) {
  const headers = { "Content-Type": "application/json", Origin: requestOrigin };
  if (cookie) headers.Cookie = cookie;
  return fetch(`${origin}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
}

test("validates CPF/CNPJ and calculates the quote on the server", async () => {
  assert.equal(isValidTaxId("529.982.247-25", "individual"), true);
  assert.equal(isValidTaxId("52998224725", "individual"), true);
  assert.equal(isValidTaxId("529.982.247-24", "individual"), true);
  assert.equal(isValidTaxId("529.982.247", "individual"), false);
  assert.equal(isValidTaxId("11.222.333/0001-81", "company"), true);
  assert.equal(isValidTaxId("11.222.333/0001-80", "company"), false);
  assert.equal(getReservation(reservation).amount, 4410);

  const response = await post("/api/quote", reservation);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { amount: 4410, currency: "BRL", nights: 1 });

  const foreignResponse = await post("/api/quote", { ...reservation, currency: "USD" });
  assert.equal(foreignResponse.status, 200);
  assert.deepEqual(await foreignResponse.json(), { amount: 793.8, currency: "USD", nights: 1 });
});

test("registers accounts with hashed passwords and protects them with server-side sessions", async () => {
  const credentials = { name: "Pessoa Teste", email: " Guest@Example.com ", password: "A secure test passphrase 2027" };
  const shortPassword = await post("/api/auth/register", { ...credentials, password: "short" });
  assert.equal(shortPassword.status, 422);

  const registration = await post("/api/auth/register", credentials);
  assert.equal(registration.status, 200);
  const registered = await registration.json();
  assert.deepEqual(registered.user, { id: 1, name: "Pessoa Teste", email: "guest@example.com" });
  assert.equal(JSON.stringify(registered).includes(credentials.password), false);
  const registrationCookie = registration.headers.get("set-cookie");
  assert.match(registrationCookie, /HttpOnly/);
  assert.match(registrationCookie, /SameSite=Strict/);
  assert.match(registrationCookie, /Max-Age=604800/);
  const cookie = registrationCookie.split(";")[0];

  const session = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: cookie } });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), registered);

  const duplicate = await post("/api/auth/register", credentials);
  assert.equal(duplicate.status, 409);

  const invalidLogin = await post("/api/auth/login", {
    email: credentials.email,
    password: "the wrong password"
  });
  assert.equal(invalidLogin.status, 401);
  assert.equal((await invalidLogin.json()).error.message, "E-mail ou senha incorretos.");

  const login = await post("/api/auth/login", {
    email: credentials.email,
    password: credentials.password
  });
  assert.equal(login.status, 200);
  assert.deepEqual((await login.json()).user, registered.user);
  const loginCookie = login.headers.get("set-cookie").split(";")[0];

  const logout = await post("/api/auth/logout", {}, origin, loginCookie);
  assert.equal(logout.status, 200);
  const loggedOut = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: loginCookie } });
  assert.deepEqual(await loggedOut.json(), { user: null });
});

test("creates and returns real Pix QR and copy-paste fields from Asaas response", async () => {
  const response = await post("/api/payments", { ...reservation, ...payer, method: "pix" });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.amount, 4410);
  assert.equal(data.qrCodeDataUrl, "data:image/png;base64,aGVsbG8=");
  assert.equal(data.copyPaste, "pix-copy-code");
  assert.ok(provider.calls.some(call => call.path.endsWith("/pixQrCode")));
});

test("creates boleto with a safe provider link and line", async () => {
  const response = await post("/api/payments", { ...reservation, ...payer, method: "boleto" });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.boletoUrl, "https://sandbox.asaas.com/b/pdf/test");
  assert.match(data.identificationField, /^12345/);
  assert.equal(data.dueDate, "2027-05-04");
});

test("creates a credit payment and returns only its safe confirmation status", async () => {
  const expiry = new Date();
  expiry.setFullYear(expiry.getFullYear() + 2);
  const cardNumber = "4242 4242 4242 4242";
  assert.equal(isValidCardNumber(cardNumber), true);
  assert.equal(isValidCardNumber("4242 4242 4242 4241"), false);
  const response = await post("/api/payments", {
    ...reservation,
    ...payer,
    method: "credit",
    cardNumber,
    cardHolderName: "Pessoa Teste",
    cardExpiry: `${expiry.getFullYear()}-${String(expiry.getMonth() + 1).padStart(2, "0")}`,
    cardCvv: "123",
    cardholderEmail: "teste@example.com",
    cardholderPhone: "(11) 99999-9999",
    cardholderPostalCode: "01310-100",
    cardholderAddressNumber: "100",
    creditAuthorization: true
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.paymentStatus, "CONFIRMED");
  assert.equal(JSON.stringify(data).includes("4242424242424242"), false);
  const payment = provider.calls.find(call => call.path === "/v3/payments" && call.body.billingType === "CREDIT_CARD");
  assert.equal(payment.body.creditCard.number, "4242424242424242");
  assert.equal(payment.body.creditCard.ccv, "123");
  assert.equal(payment.body.creditCardHolderInfo.cpfCnpj, "52998224725");
  assert.equal(payment.body.creditCardHolderInfo.email, "teste@example.com");
  assert.equal(payment.body.remoteIp, "127.0.0.1");
  const customer = provider.calls.find(call => call.path === "/v3/customers" && call.body.email === "teste@example.com");
  assert.equal(customer.body.email, "teste@example.com");
  assert.equal(customer.body.postalCode, "01310100");
});

test("rejects debit and invalid origins without calling Asaas", async () => {
  const initialCalls = provider.calls.length;
  const debit = await post("/api/payments", { ...reservation, ...payer, method: "debit" });
  assert.equal(debit.status, 422);
  assert.equal((await debit.json()).error.code, "DEBIT_UNAVAILABLE");

  const invalidOrigin = await post("/api/quote", reservation, "https://attacker.example");
  assert.equal(invalidOrigin.status, 403);
  assert.equal(provider.calls.length, initialCalls);
});

test("rejects invalid tax ID and unsupported experiences", async () => {
  const invalidTaxId = await post("/api/payments", {
    ...reservation, ...payer, taxId: "529982247", method: "pix"
  });
  assert.equal(invalidTaxId.status, 422);
  assert.equal((await invalidTaxId.json()).error.code, "INVALID_TAX_ID");

  const unsupportedExperience = await post("/api/quote", { ...reservation, experience: "spa" });
  assert.equal(unsupportedExperience.status, 422);
  assert.equal((await unsupportedExperience.json()).error.code, "EXPERIENCE_UNAVAILABLE");
});

test("rejects invalid birth dates and unsafe payer names", async () => {
  const invalidBirthDate = await post("/api/quote", {
    ...reservation, birthDate: "2099-01-01"
  });
  assert.equal(invalidBirthDate.status, 422);
  assert.equal((await invalidBirthDate.json()).error.code, "INVALID_BIRTH_DATE");

  assert.throws(
    () => getPayer({ ...payer, name: "Teste <script>" }),
    error => error.code === "INVALID_NAME"
  );
});

test("requires a trusted HTTPS proxy for production API requests", async () => {
  const productionServer = createServer({
    env: {
      NODE_ENV: "production",
      APP_BASE_URL: "https://hotel.example",
      ACCOUNT_ENCRYPTION_KEY: "a".repeat(64)
    },
    fetchImpl: provider.fetchImpl
  });
  await new Promise(resolve => productionServer.listen(0, "127.0.0.1", resolve));
  const response = await fetch(`http://127.0.0.1:${productionServer.address().port}/api/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://hotel.example" },
    body: JSON.stringify(reservation)
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "HTTPS_REQUIRED");
  await new Promise((resolve, reject) => productionServer.close(error => error ? reject(error) : resolve()));
});
