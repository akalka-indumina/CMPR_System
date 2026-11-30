// api.js - every call to the protected server API (auth, complaints, settings, accounts, officers, registrations).
// Authentication uses HttpOnly cookies sent automatically via credentials: 'include' (no token stored in JS storage).
let onUnauthorized = null;
let currentPortal = 'public';

export const setPortalMode = portal => { currentPortal = portal === 'staff' ? 'staff' : 'public'; };
export const setUnauthorizedHandler = handler => { onUnauthorized = handler; };
export const authHeaders = () => ({
  'X-Requested-With': 'XMLHttpRequest',
  'X-CMPR-Portal': currentPortal,
});

export class ApiError extends Error {
  constructor(message, status, payload = null) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

async function request(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'include',
      headers: { ...(raw ? {} : { 'Content-Type': 'application/json' }), ...authHeaders(), ...headers },
      body: raw || body === undefined ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Could not reach the server. Check that it is running.', 0);
  }
  let payload = null;
  try { payload = await response.json(); } catch { /* no JSON body */ }
  if (!response.ok) {
    if (response.status === 401 && onUnauthorized) onUnauthorized();
    throw new ApiError(payload?.error || `Request failed (${response.status}).`, response.status, payload);
  }
  return payload;
}

const enc = encodeURIComponent;

// Auth & sessions (HttpOnly cookie managed by server)
export const login = (identifier, password, portal) => request('/api/auth/login', { method: 'POST', body: { identifier, password, portal } });
export const logout = () => request('/api/auth/logout', { method: 'POST' }).catch(() => {});
export const changePassword = (currentPassword, newPassword) => request('/api/auth/change-password', {
  method: 'POST',
  body: { currentPassword, newPassword },
});
export const fetchSession = () => request('/api/auth/session');
export const verifyOfficer = (email, password) => request('/api/auth/verify-officer', { method: 'POST', body: { email, password } }).then(result => result.officer);
export const clearOfficer = () => request('/api/auth/verify-officer', { method: 'DELETE' });

// Complaints & evidence
export const fetchComplaints = () => request('/api/complaints').then(result => result.complaints);
export const createComplaint = payload => request('/api/complaints', { method: 'POST', body: payload }).then(result => result.complaint);
export const complaintAction = (id, payload) => request(`/api/complaints/${enc(id)}/actions`, { method: 'POST', body: payload }).then(result => result.complaint);

export const uploadEvidence = (id, file) => request(`/api/complaints/${enc(id)}/evidence`, {
  method: 'POST',
  raw: true,
  headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': enc(file.name) },
  body: file,
}).then(result => result.complaint);

// Download evidence safely as an attachment instead of opening untrusted PDFs/blobs in a same-origin tab.
export async function openEvidence(complaintId, evidence) {
  let response;
  try {
    response = await fetch(`/api/complaints/${enc(complaintId)}/evidence/${enc(evidence.id)}`, {
      credentials: 'include',
      headers: authHeaders(),
    });
  } catch {
    throw new ApiError('Could not reach the server.', 0);
  }
  if (!response.ok) {
    let message = `Could not download the file (${response.status}).`;
    try { message = (await response.json()).error || message; } catch { /* ignore */ }
    throw new ApiError(message, response.status);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = evidence.name || 'evidence';
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}

// Audit log (admin read-only)
export const fetchAudit = () => request('/api/audit').then(result => result.logs);

// System settings (admin)
export const fetchSettings = () => request('/api/settings');
export const saveSettings = payload => request('/api/settings', { method: 'PUT', body: payload });

// Station accounts (admin, server-generated IDs & hashing)
export const createStationAccount = payload => request('/api/station-accounts', { method: 'POST', body: payload });
export const updateStationAccount = (id, payload) => request(`/api/station-accounts/${enc(id)}`, { method: 'PUT', body: payload });

// Police officers (admin, server-side validation & hashing)
export const createOfficer = payload => request('/api/officers', { method: 'POST', body: payload });
export const updateOfficer = (id, payload) => request(`/api/officers/${enc(id)}`, { method: 'PUT', body: payload });

// Police stations (admin)
export const toggleStation = code => request(`/api/stations/${enc(code)}/toggle`, { method: 'POST' }).then(result => result.station);

// Own profile (signed-in non-station user)
export const updateProfile = payload => request('/api/profile', { method: 'PUT', body: payload });

// Notifications
export const markNotificationRead = id => request(`/api/notifications/${enc(id)}/read`, { method: 'POST' });
export const markAllNotificationsRead = () => request('/api/notifications/read-all', { method: 'POST' });

// Citizen registrations (public submit & verified status, admin approve/reject)
export const submitRegistration = payload => request('/api/registrations', { method: 'POST', body: payload });
export const fetchRegistrationStatus = ({ referenceNumber, lookupToken, email, identityNumber }) => request('/api/registrations/status', {
  method: 'POST',
  body: {
    referenceNumber,
    ...(lookupToken ? { lookupToken } : {}),
    ...(email ? { email } : {}),
    ...(identityNumber ? { identityNumber } : {}),
  },
}).then(result => result.application);
export const approveRegistration = id => request(`/api/registrations/${enc(id)}/approve`, { method: 'POST' });
export const rejectRegistration = (id, reason) => request(`/api/registrations/${enc(id)}/reject`, { method: 'POST', body: { reason } });
