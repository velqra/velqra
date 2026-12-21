export const BACKEND_ORIGIN = import.meta.env.DEV ? '' : 'https://velqra-aeap.onrender.com';
export const API_BASE = `${BACKEND_ORIGIN}/api`;
export const API_URL = `${API_BASE}/products`;
export const AUTH_URL = `${API_BASE}/auth`;
export const IMAGE_URL = `${BACKEND_ORIGIN}/uploads`;
export const ORDERS_URL = `${API_BASE}/orders`;
