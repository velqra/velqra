const isDeliveryAssignableOrder = (order, onlinePaymentVerified = false) =>
  Boolean(order &&
    ['Confirmed', 'Payment Verified', 'Shipped'].includes(order.status) &&
    ((order.payment_method || 'cod') !== 'online' || onlinePaymentVerified));

const canDriverDeliverOrder = (order, deliveryPersonId) =>
  Boolean(order && deliveryPersonId &&
    order.delivery_person_id === deliveryPersonId &&
    order.status === 'Shipped');

const canDriverReceiveReturn = (returnRequest, order, deliveryPersonId) =>
  Boolean(returnRequest && order && deliveryPersonId &&
    order.delivery_person_id === deliveryPersonId &&
    returnRequest.status === 'Pickup Scheduled');

module.exports = {
  isDeliveryAssignableOrder,
  canDriverDeliverOrder,
  canDriverReceiveReturn
};
