const canDriverDeliverOrder = (order, deliveryPersonId) =>
  Boolean(order && deliveryPersonId &&
    order.delivery_person_id === deliveryPersonId &&
    order.status === 'Shipped');

const canDriverReceiveReturn = (returnRequest, order, deliveryPersonId) =>
  Boolean(returnRequest && order && deliveryPersonId &&
    order.delivery_person_id === deliveryPersonId &&
    returnRequest.status === 'Pickup Scheduled');

module.exports = { canDriverDeliverOrder, canDriverReceiveReturn };
