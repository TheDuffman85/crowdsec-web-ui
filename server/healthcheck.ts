import { checkHealth } from './container-health';

// Entry point for the Docker HEALTHCHECK: exits 0 when the server is live.
void checkHealth(process.env).then((healthy) => process.exit(healthy ? 0 : 1));
