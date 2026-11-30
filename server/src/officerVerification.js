// officerVerification.js - the rule for "which officer is sitting at the station account?".
// Pure functions (no database, no Express) so they are easy to read and to test.
import { PROFILE_COLLECTIONS } from './roles.js';

export { PROFILE_COLLECTIONS };

export const normalizeEmail = value => String(value || '').trim().toLowerCase();

// Decide the result AFTER the password was already checked.
//   officerProfile  -> the record from the `officers` collection (null if missing)
//   stationProfile  -> the signed-in station account's record (from `accounts`)
export function checkOfficerStation(officerProfile, stationProfile) {
  if (!officerProfile || officerProfile.active === false) {
    return { error: { status: 401, message: 'Email or password is incorrect.' } };
  }
  if (!stationProfile?.stationCode || officerProfile.stationCode !== stationProfile.stationCode) {
    return {
      error: {
        status: 403,
        message: `${officerProfile.name || 'This officer'} is not registered at ${stationProfile?.station || 'this'} police station. Access denied.`,
      },
    };
  }
  return { officer: { id: officerProfile.id, name: officerProfile.name, rank: officerProfile.rank || '' } };
}
