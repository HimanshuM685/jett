// Testnet values for settings left unset. The coordinator has the same ones in Config::from_lookup.
// On any other network every setting must be given, so real money never meets a testnet default.
const TESTNET = {
  JETT_NETWORK: "stellar:testnet",
  JETT_ASSET: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", // USDC's own address, as x402 names it
  JETT_PAYOUT_ASSET: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", // the same USDC
  STELLAR_HORIZON_URL: "https://horizon-testnet.stellar.org",
  JETT_COORDINATOR_URL: "http://127.0.0.1:8787",
  JETT_PUBLIC_URL: "http://127.0.0.1:8787",
  JETT_PAYOUT_MIN: "1000000", // 0.1 USDC
};

/** @param {string} name @returns {string | undefined} */
export function setting(name) {
  const testnet = (process.env.JETT_NETWORK || TESTNET.JETT_NETWORK) === TESTNET.JETT_NETWORK;
  return process.env[name] || (testnet ? /** @type {Record<string, string>} */ (TESTNET)[name] : undefined);
}
