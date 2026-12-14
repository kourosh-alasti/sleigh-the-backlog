// Shared demo login. The credentials stay on the server, and the sign-in page
// only offers it when both are set. Access still comes from the operations allowlists.
export function demoAccount() {
  const email = process.env.DEMO_ACCOUNT_EMAIL;
  const password = process.env.DEMO_ACCOUNT_PASSWORD;
  return email && password ? { email, password } : undefined;
}
