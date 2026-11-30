// roles.js - small constants shared by the server files (no imports, easy to test).
export const PROFILE_COLLECTIONS = {
  admin: 'administrators',
  station: 'accounts',
  officer: 'officers',
  citizen: 'citizens',
};

export const PORTAL_ROLES = {
  staff: ['admin', 'station', 'officer'],
  public: ['citizen'],
};

export const ROLE_LABEL = {
  admin: 'Super Administrator',
  station: 'Police Station Account',
  officer: 'Police Officer',
  citizen: 'Citizen',
};

// What goes in the "User" column: Citizen -> NIC / ID number, Super Admin -> email,
// Station account -> Account ID, Officer -> Officer ID.
export function userRefFor(role, user, profile) {
  switch (role) {
    case 'citizen': return profile?.identityNumber || profile?.nic || profile?.id || user?.id || '';
    case 'admin': return user?.email || profile?.id || '';
    case 'station':
    case 'officer': return profile?.id || user?.profileId || user?.id || '';
    default: return user?.id || '';
  }
}
