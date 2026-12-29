-- One x402 transaction pays for one call. The replay guard in memory is lost on a restart; this is not.
CREATE UNIQUE INDEX jobs_x402_tx ON jobs (x402_tx);
