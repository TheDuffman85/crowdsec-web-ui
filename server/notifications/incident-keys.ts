/**
 * Availability incidents are keyed by instance, also with one configured: an incident of a replaced
 * instance is then resolved silently instead of reporting the replacement's recovery or hiding its outage.
 */
export function lapiAvailabilityIncidentPrefix(instanceId: string): string {
  return `${encodeURIComponent(instanceId)}:lapi-availability`;
}

/** The key of an instance's ongoing outage. */
export function lapiOutageIncidentKey(instanceId: string): string {
  return `${lapiAvailabilityIncidentPrefix(instanceId)}:offline`;
}

/** The outage incident key of versions that left out the instance when only one was configured. */
export const LEGACY_LAPI_OUTAGE_INCIDENT_KEY = 'lapi-availability:offline';
