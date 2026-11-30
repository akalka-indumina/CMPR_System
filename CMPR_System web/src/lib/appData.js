import { authHeaders } from './api';

const LEGACY_APP_DATA_STORAGE_KEYS = ['pcms-demo-data-v1', 'pcms-app-data-v2', 'pcms-app-data-v3'];
const LEGACY_SESSION_STORAGE_KEYS = ['pcms-citizen-session-v1', 'pcms-staff-session-v1'];

export const INITIAL_APP_DATA = {
  complaints: [],
  users: [],
  administrators: [],
  citizens: [],
  accounts: [],
  stations: [],
  officers: [],
  notifications: [],
  audit: [],
  registrationApplications: [],
};

// Clear any leftover localStorage caches and legacy sessionStorage tokens.
export function clearLegacyLocalData() {
  if (typeof window === 'undefined') return;
  try {
    LEGACY_APP_DATA_STORAGE_KEYS.forEach(key => window.localStorage.removeItem(key));
  } catch { /* ignore */ }
  try {
    LEGACY_SESSION_STORAGE_KEYS.forEach(key => window.sessionStorage.removeItem(key));
  } catch { /* ignore */ }
}

const SHARED_DATA_ENDPOINT = '/api/data';
const SHARED_DOCUMENT_ENDPOINT = '/api/documents';

export async function loadSharedAppData() {
  const response = await fetch(SHARED_DATA_ENDPOINT, {
    credentials: 'include',
    headers: authHeaders(),
  });
  if (response.status === 401 || response.status === 404) return null;
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error || `Shared application data request failed (${response.status}).`);
  }
  return { ...INITIAL_APP_DATA, ...(result.data || {}) };
}

export const readFileAsDataUrl = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error || new Error('Could not read the registration document.'));
  reader.readAsDataURL(file);
});

export async function encodeRegistrationDocuments(files) {
  const documents = {};
  for (const [slot, file] of Object.entries(files)) {
    const extension = file.name.split('.').pop()?.toLowerCase();
    const type = file.type || (extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : 'image/png');
    documents[slot] = { name: file.name, type, dataUrl: await readFileAsDataUrl(file) };
  }
  return documents;
}

export async function loadSharedRegistrationDocuments(applicationId) {
  const response = await fetch(`${SHARED_DOCUMENT_ENDPOINT}/${encodeURIComponent(applicationId)}`, {
    credentials: 'include',
    headers: authHeaders(),
  });
  if (response.status === 404) return null;
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error || `Registration document request failed (${response.status}).`);
  }
  return Object.fromEntries(Object.entries(result.documents || {}).map(([slot, document]) => [slot, document.dataUrl]));
}
