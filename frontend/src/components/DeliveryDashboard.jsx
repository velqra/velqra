import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { useNavigate } from 'react-router-dom';
import { API_BASE } from '../config/app';

const authHeaders = () => ({
  Authorization: `Bearer ${sessionStorage.getItem('velqra_user_token') || ''}`
});

const formatAddress = customer => [
  customer.address,
  customer.landmark,
  [customer.city, customer.district, customer.state, customer.pincode].filter(Boolean).join(', '),
  customer.country
].filter(Boolean).join(', ');

const formatItems = items => (items || []).map(item =>
  `${item.name} × ${item.quantity}`
).join(', ');

export default function DeliveryDashboard({ currentUser, onLogout }) {
  const navigate = useNavigate();
  const [dashboard, setDashboard] = useState({ orders: [], returns: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [updatingId, setUpdatingId] = useState('');

  const loadDashboard = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const { data } = await axios.get(`${API_BASE}/delivery/dashboard`, {
        headers: authHeaders()
      });
      setDashboard({ orders: data.orders || [], returns: data.returns || [] });
      setError('');
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Dashboard load nahi ho paya. Refresh karke dekhein.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDashboard();
    const timer = window.setInterval(() => loadDashboard(true), 30000);
    return () => window.clearInterval(timer);
  }, [loadDashboard]);

  const updateStatus = async (itemId, endpoint, status, successMessage) => {
    setUpdatingId(itemId);
    setNotice('');
    try {
      await axios.patch(`${API_BASE}${endpoint}`, { status }, { headers: authHeaders() });
      setNotice(successMessage);
      await loadDashboard(true);
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Status update nahi ho paya. Dobara try karein.');
    } finally {
      setUpdatingId('');
    }
  };

  const logout = () => {
    onLogout();
    navigate('/login', { replace: true });
  };

  return (
    <main className="min-h-screen bg-slate-100 px-4 py-6 text-slate-900 sm:px-6 lg:px-10">
      <div className="mx-auto max-w-5xl">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-white p-5 shadow-sm">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.18em] text-emerald-700">VELQRA delivery</p>
            <h1 className="mt-1 text-2xl font-black">Namaste, {currentUser?.name || 'Delivery Partner'}</h1>
            <p className="mt-1 text-sm text-slate-500">Aapko sirf admin-assigned deliveries aur return pickups dikhte hain.</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => loadDashboard()}
              disabled={loading}
              className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold hover:bg-slate-50 disabled:opacity-50"
            >
              {loading ? 'Loading…' : 'Refresh'}
            </button>
            <button
              type="button"
              onClick={logout}
              className="rounded-xl bg-slate-900 px-4 py-2 text-sm font-bold text-white hover:bg-slate-700"
            >
              Log out
            </button>
          </div>
        </header>

        {error && (
          <div role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            {notice}
          </div>
        )}

        <section className="mb-8">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-extrabold">Deliveries to complete</h2>
            <span className="rounded-full bg-blue-100 px-3 py-1 text-xs font-bold text-blue-800">
              {dashboard.orders.length}
            </span>
          </div>
          {loading && dashboard.orders.length === 0 ? (
            <p className="rounded-2xl bg-white p-6 text-sm text-slate-500">Deliveries load ho rahi hain…</p>
          ) : dashboard.orders.length === 0 ? (
            <p className="rounded-2xl bg-white p-6 text-sm text-slate-500">Abhi koi eligible order assign nahi hai.</p>
          ) : (
            <div className="grid gap-4">
              {dashboard.orders.map(order => (
                <article key={order.id} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wide text-slate-400">Order #{order.orderCode}</p>
                      <h3 className="mt-1 text-lg font-extrabold">{order.customer.name}</h3>
                    </div>
                    <span className="rounded-full bg-blue-100 px-3 py-1 text-xs font-bold text-blue-800">
                      {order.status === 'Shipped' ? 'Shipped' : `${order.status} · Awaiting shipment`}
                    </span>
                  </div>
                  <p className="mt-3 text-sm text-slate-700">{formatAddress(order.customer)}</p>
                  <p className="mt-2 text-sm text-slate-500">{formatItems(order.items) || 'Order items'}</p>
                  <p className="mt-2 text-sm font-bold">
                    {order.paymentMethod === 'cod' ? `COD: ₹${order.total.toLocaleString('en-IN')}` : 'Prepaid order'}
                  </p>
                  <div className="mt-4 flex flex-wrap gap-2">
                    {order.customer.phone && (
                      <a
                        href={`tel:${order.customer.phone}`}
                        className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold hover:bg-slate-50"
                      >
                        Call customer
                      </a>
                    )}
                    {order.status === 'Shipped' ? (
                      <button
                        type="button"
                        disabled={updatingId === order.id}
                        onClick={() => updateStatus(
                          order.id,
                          `/delivery/orders/${order.id}/status`,
                          'Delivered',
                          `Order #${order.orderCode} delivered successfully.`
                        )}
                        className="rounded-xl bg-emerald-700 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                      >
                        {updatingId === order.id ? 'Updating…' : 'Mark delivered'}
                      </button>
                    ) : (
                      <p className="self-center text-xs text-slate-500">
                        Mark delivered option shipment shipped hone ke baad dikhega.
                      </p>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>

        <section>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-extrabold">Return pickups</h2>
            <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-800">
              {dashboard.returns.length}
            </span>
          </div>
          {loading && dashboard.returns.length === 0 ? (
            <p className="rounded-2xl bg-white p-6 text-sm text-slate-500">Return pickups load ho rahe hain…</p>
          ) : dashboard.returns.length === 0 ? (
            <p className="rounded-2xl bg-white p-6 text-sm text-slate-500">Abhi koi scheduled return pickup assign nahi hai.</p>
          ) : (
            <div className="grid gap-4">
              {dashboard.returns.map(returnRequest => (
                <article key={returnRequest.id} className="rounded-2xl border border-amber-200 bg-white p-5 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wide text-slate-400">Return · Order #{returnRequest.orderCode}</p>
                      <h3 className="mt-1 text-lg font-extrabold">{returnRequest.customer.name}</h3>
                    </div>
                    <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-800">
                      Pickup Scheduled
                    </span>
                  </div>
                  <p className="mt-3 text-sm text-slate-700">{formatAddress(returnRequest.customer)}</p>
                  <p className="mt-2 text-sm text-slate-500">{formatItems(returnRequest.items) || 'Return items'}</p>
                  <p className="mt-2 text-sm"><span className="font-bold">Reason:</span> {returnRequest.reason}</p>
                  {returnRequest.description && <p className="mt-1 text-sm text-slate-500">{returnRequest.description}</p>}
                  <div className="mt-4 flex flex-wrap gap-2">
                    {returnRequest.customer.phone && (
                      <a
                        href={`tel:${returnRequest.customer.phone}`}
                        className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold hover:bg-slate-50"
                      >
                        Call customer
                      </a>
                    )}
                    <button
                      type="button"
                      disabled={updatingId === returnRequest.id}
                      onClick={() => updateStatus(
                        returnRequest.id,
                        `/delivery/returns/${returnRequest.id}/status`,
                        'Item Received',
                        `Return pickup for order #${returnRequest.orderCode} marked received.`
                      )}
                      className="rounded-xl bg-amber-700 px-4 py-2 text-sm font-bold text-white hover:bg-amber-800 disabled:opacity-50"
                    >
                      {updatingId === returnRequest.id ? 'Updating…' : 'Mark item received'}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
          <p className="mt-4 text-xs text-slate-500">
            Refunds aur refund status admin/PayU ke control mein rahenge.
          </p>
        </section>
      </div>
    </main>
  );
}
