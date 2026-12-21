const { validationResult } = require('express-validator');
const orderModel = require('../models/orderModel');
const userModel = require('../models/userModel');
const stripe = require('../services/stripeClient');
const { buildCheckoutFromCart, CheckoutError } = require('../services/checkoutService');

/** Statuts Stripe d'un paiement pas encore confirmé (son montant peut encore être modifié). */
const OPEN_PAYMENT_STATUSES = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

/**
 * Enregistre la commande juste avant que le client confirme son paiement.
 * Les articles et les montants sont recalculés à partir du panier en base : ceux envoyés par
 * le client sont ignorés. La commande reste « en attente de paiement » jusqu'à ce que le
 * webhook Stripe confirme l'encaissement (voir paymentController).
 * @param {Object} req - Paramètre :userID ; corps : paymentIntentId, shippingAddress
 * @param {Object} res - 201 (créée) ou 200 (nouvel essai) {order, amountUpdated} | 400 | 403 | 404 | 409 | 500
 */
const createOrder = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const userID = req.params.userID;
        const { paymentIntentId } = req.body;
        const { firstName, lastName, address, city, country, postalCode } = req.body.shippingAddress;

        // Le paiement doit avoir été préparé pour cet utilisateur et ne pas être déjà finalisé
        const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
        if (paymentIntent.metadata?.userId !== String(userID)) {
            return res.status(403).json({ message: "Ce paiement n'appartient pas à cet utilisateur." });
        }
        if (!OPEN_PAYMENT_STATUSES.includes(paymentIntent.status)) {
            return res.status(409).json({ message: 'Ce paiement est déjà finalisé.' });
        }

        const checkout = await buildCheckoutFromCart(userID);

        // Si le panier a changé depuis la préparation du paiement, le montant Stripe est mis à jour
        // et le client doit afficher le nouveau total avant de payer
        const amountUpdated = paymentIntent.amount !== checkout.totalCents;
        if (amountUpdated) {
            await stripe.paymentIntents.update(paymentIntentId, { amount: checkout.totalCents });
        }

        const orderData = {
            items: checkout.items,
            subtotal: checkout.subtotal,
            shippingFee: checkout.shippingFee,
            total: checkout.total,
            shippingAddress: { firstName, lastName, address, city, country, postalCode },
            status: 'pending',
            paymentStatus: 'pending'
        };

        // Un nouvel essai sur le même paiement (ex. : carte refusée) réutilise la même commande
        let order = await orderModel.findOne({ paymentIntentId });
        const isNewOrder = !order;

        if (isNewOrder) {
            order = await orderModel.create({ userId: userID, paymentIntentId, ...orderData });
            await userModel.findByIdAndUpdate(userID, { $addToSet: { orders: order._id } });
        } else {
            order.set(orderData);
            await order.save();
        }

        res.status(isNewOrder ? 201 : 200).json({
            message: 'Commande enregistrée, en attente de paiement',
            order,
            amountUpdated
        });

    } catch (error) {
        if (error instanceof CheckoutError) {
            return res.status(error.status).json({ message: error.message });
        }
        if (error.type === 'StripeInvalidRequestError' && error.statusCode === 404) {
            return res.status(400).json({ message: 'Paiement introuvable.' });
        }
        console.error('Error creating order:', error.message);
        res.status(500).json({ message: 'Impossible de créer la commande.' });
    }
};

const getUserOrders = async (req, res) => {
    try {
        const userID = req.params.userID;

        const user = await userModel.findById(userID).populate('orders');
        
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        const orders = await orderModel
            .find({ userId: userID })
            .sort({ createdAt: -1 })
            .lean();

        res.status(200).json({ 
            data: orders,
            count: orders.length 
        });

    } catch (error) {
        console.error('Error fetching orders:', error);
        res.status(500).json({ message: error.message });
    }
};

const getOrderById = async (req, res) => {
    try {
        const { orderID } = req.params;

        const order = await orderModel.findById(orderID).lean();

        if (!order) {
            return res.status(404).json({ message: 'Order not found' });
        }

        const isOwner = String(order.userId) === String(req.user.id);
        if (!isOwner && req.user.role !== 'admin') {
            return res.status(403).json({ message: "Vous n'êtes pas autorisé à accéder à cette commande." });
        }

        res.status(200).json({ data: order });

    } catch (error) {
        console.error('Error fetching order:', error);
        res.status(500).json({ message: error.message });
    }
};

/**
 * Back-office — Liste toutes les commandes, tous clients confondus (admin uniquement).
 */
const getAllOrders = async (req, res) => {
    try {
        const orders = await orderModel.find().sort({ createdAt: -1 }).lean();
        res.status(200).json({ data: orders, count: orders.length });
    } catch (error) {
        console.error('Error fetching all orders:', error);
        res.status(500).json({ message: error.message });
    }
};

const updateOrderStatus = async (req, res) => {
    try {
        const { orderID } = req.params;
        const { status } = req.body;

        const validStatuses = ['pending', 'processing', 'shipped', 'delivered', 'cancelled'];
        
        if (!validStatuses.includes(status)) {
            return res.status(400).json({ message: 'Invalid status' });
        }

        const order = await orderModel.findByIdAndUpdate(
            orderID, 
            { status, updatedAt: Date.now() },
            { new: true }
        );

        if (!order) {
            return res.status(404).json({ message: 'Order not found' });
        }

        res.status(200).json({ 
            message: 'Order status updated', 
            order 
        });

    } catch (error) {
        console.error('Error updating order:', error);
        res.status(500).json({ message: error.message });
    }
};

const cancelOrder = async (req, res) => {
    try {
        const { orderID } = req.params;

        const order = await orderModel.findById(orderID);

        if (!order) {
            return res.status(404).json({ message: 'Order not found' });
        }

        const isOwner = String(order.userId) === String(req.user.id);
        if (!isOwner && req.user.role !== 'admin') {
            return res.status(403).json({ message: "Vous n'êtes pas autorisé à annuler cette commande." });
        }

        if (order.status === 'shipped' || order.status === 'delivered') {
            return res.status(400).json({ 
                message: 'Cannot cancel order that has been shipped or delivered' 
            });
        }

        order.status = 'cancelled';
        order.updatedAt = Date.now();
        await order.save();

        res.status(200).json({ 
            message: 'Order cancelled successfully', 
            order 
        });

    } catch (error) {
        console.error('Error cancelling order:', error);
        res.status(500).json({ message: error.message });
    }
};

module.exports = {
    createOrder,
    getUserOrders,
    getOrderById,
    getAllOrders,
    updateOrderStatus,
    cancelOrder
};
