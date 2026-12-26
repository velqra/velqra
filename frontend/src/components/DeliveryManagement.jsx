import { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { API_BASE } from '../config/app';

const authHeaders = () => ({
  Authorization: `Bearer ${sessionStorage.getItem('velqra_user_token') || ''}`
});

export default function DeliveryManagement({ orders, returnRequests, onOrderUpdated }) {
  const [deliveryPersons, setDeliveryPersons] = useState([]);
  const [form, setForm] = useState({ name: '', email: '', phone: '', password: '' });
  const [loading, setLoading] = useState(true);
  const [savingAccount, setSavingAccount] = useState(false);
  const [savingOrderId, setSavingOrderId] = useState('');
  const [assignments, setAssignments] = useState({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const pickupOrderIds = useMemo(() => new Set(
    (returnRequests || [])
      .filter(returnRequest => returnRequest.status === 'Pickup Scheduled')
      .map(returnRequest => returnRequest.orderId)
  ), [returnRequests]);
  const eligibleOrders = useMemo(() => (orders || []).filter(order =>
    ['Confirmed', 'Payment Verified', 'Shipped'].includes(order.status) ||
    pickupOrderIds.has(order._id)
  ), [orders, pickupOrderIds]);

  const loadDeliveryPersons = async () => {
    setLoading(true);
    try {
      const { data } = await axios.get(`${API_BASE}/admin/delivery-persons`, {
        headers: authHeaders()
      });
      setDeliveryPersons(data.deliveryPersons || []);
      setError('');
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Delivery accounts load nahi ho paye.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDeliveryPersons();
  }, []);

  const createDeliveryPerson = async event => {
    event.preventDefault();
    setSavingAccount(true);
    setError('');
    setNotice('');
    try {
      const { data } = await axios.post(`${API_BASE}/admin/delivery-persons`, form, {
        headers: authHeaders()
      });
      setDeliveryPersons(current => [data.deliveryPerson, ...current]);
      setForm({ name: '', email: '', phone: '', password: '' });
      setNotice(`Delivery account ${data.deliveryPerson.name} create ho gaya. Login page se sign in kar sakte hain.`);
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Delivery account create nahi ho paya.');
    } finally {
      setSavingAccount(false);
    }
  };

  const saveAssignment = async order => {
    setSavingOrderId(order._id);
    setError('');
    setNotice('');
    try {
      const deliveryPersonId = assignments[order._id] ?? order.deliveryPersonId ?? null;
      const { data } = await axios.patch(
        `${API_BASE}/admin/orders/${order._id}/delivery-person`,
        { deliveryPersonId: deliveryPersonId || null },
        { headers: authHeaders() }
      );
      onOrderUpdated(data.order);
      setNotice(`Order #${order._id.slice(-6).toUpperCase()} assignment update ho gaya.`);
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Order assign nahi ho paya.');
    } finally {
      setSavingOrderId('');
    }
  };

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-5">
        <h2 className="text-lg font-extrabold text-slate-800">Delivery team</h2>
        <p className="mt-1 text-xs text-slate-500">
          COD aur payment-verified orders shipment se pehle assign karein; delivered status sirf shipped orders ke liye hai. Scheduled return pickups bhi assign ho sakte hain.
        </p>
      </div>

      {error && <p role="alert" className="mb-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}
      {notice && <p role="status" className="mb-4 rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</p>}

      <form onSubmit={createDeliveryPerson} className="grid gap-3 rounded-xl bg-slate-50 p-4 sm:grid-cols-2">
        <label className="text-xs font-bold text-slate-600">
          Full name
          <input
            required
            maxLength={100}
            value={form.name}
            onChange={event => setForm(current => ({ ...current, name: event.target.value }))}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal"
          />
        </label>
        <label className="text-xs font-bold text-slate-600">
          Email (login)
          <input
            type="email"
            required
            maxLength={254}
            value={form.email}
            onChange={event => setForm(current => ({ ...current, email: event.target.value }))}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal"
          />
        </label>
        <label className="text-xs font-bold text-slate-600">
          Mobile number
          <input
            type="tel"
            inputMode="numeric"
            pattern="[6-9][0-9]{9}"
            maxLength={10}
            required
            value={form.phone}
            onChange={event => setForm(current => ({ ...current, phone: event.target.value.replace(/\D/g, '').slice(0, 10) }))}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal"
          />
        </label>
        <label className="text-xs font-bold text-slate-600">
          Initial password (12+ characters)
          <input
            type="password"
            autoComplete="new-password"
            minLength={12}
            maxLength={72}
            required
            value={form.password}
            onChange={event => setForm(current => ({ ...current, password: event.target.value }))}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal"
          />
        </label>
        <button
          type="submit"
          disabled={savingAccount}
          className="rounded-lg bg-[#0B3C5D] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#07263b] disabled:opacity-50 sm:col-span-2"
        >
          {savingAccount ? 'Creating account…' : 'Create delivery account'}
        </button>
      </form>

      <div className="mt-6">
        <h3 className="mb-3 text-sm font-extrabold text-slate-800">Assign orders</h3>
        {loading ? (
          <p className="text-sm text-slate-500">Delivery accounts load ho rahe hain…</p>
        ) : eligibleOrders.length === 0 ? (
          <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-500">
            Assign karne ke liye koi confirmed, payment-verified, shipped order ya scheduled return pickup nahi hai.
          </p>
        ) : (
          <div className="space-y-3">
            {eligibleOrders.map(order => (
              <div key={order._id} className="flex flex-col gap-3 rounded-xl border border-slate-200 p-3 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-extrabold text-slate-800">
                    Order #{order._id.slice(-6).toUpperCase()}
                  </p>
                  <p className="text-xs text-slate-500">
                    {order.delivery?.fullName || order.userName || 'Customer'} · {order.status}
                  </p>
                </div>
                <select
                  aria-label={`Delivery person for order ${order._id}`}
                  value={assignments[order._id] ?? order.deliveryPersonId ?? ''}
                  onChange={event => setAssignments(current => ({ ...current, [order._id]: event.target.value }))}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="">Unassigned</option>
                  {deliveryPersons.map(person => (
                    <option key={person.id} value={person.id}>{person.name} · {person.phone}</option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={savingOrderId === order._id}
                  onClick={() => saveAssignment(order)}
                  className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  {savingOrderId === order._id ? 'Saving…' : 'Save assignment'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
