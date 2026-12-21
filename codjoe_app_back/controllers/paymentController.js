/**
 * @module paymentController
 * @description Paiement Stripe (C29) : préparation du paiement, avec un montant calculé côté
 * serveur, et réception des événements Stripe (webhook), seule source de confirmation d'une commande.
 */

const config = require('../config');
const stripe = require('../services/stripeClient');
const orderModel = require('../models/orderModel');
const userModel = require('../models/userModel');
const { buildCheckoutFromCart, toCents, CheckoutError, CURRENCY } = require('../services/checkoutService');

/**
 * Prépare le paiement du panier de l'utilisateur : crée un PaymentIntent Stripe dont le montant
 * est calculé à partir des prix en base. Tout montant envoyé par le client est ignoré.
 * @param {Object} req - Paramètre :userID
 * @param {Object} res - 201 {clientSecret, paymentIntentId, items, subtotal, shippingFee, total} | 400 | 404 | 500
 */
const createCheckout = async (req, res) => {
    try {
        const { userID } = req.params;
        const checkout = await buildCheckoutFromCart(userID);

        const paymentIntent = await stripe.paymentIntents.create({
            amount: checkout.totalCents,
            currency: CURRENCY,
            automatic_payment_methods: { enabled: true },
            ...(config.stripe_pay_method && { payment_method_configuration: config.stripe_pay_method }),
            // Permet de vérifier, à la création de la commande, que ce paiement appartient à l'utilisateur
            metadata: { userId: String(userID) }
        });

        res.status(201).json({
            clientSecret: paymentIntent.client_secret,
            paymentIntentId: paymentIntent.id,
            items: checkout.items,
            subtotal: checkout.subtotal,
            shippingFee: checkout.shippingFee,
            total: checkout.total
        });
    } catch (error) {
        if (error instanceof CheckoutError) {
            return res.status(error.status).json({ message: error.message });
        }
        console.error('Error creating checkout:', error.message);
        res.status(500).json({ message: "Impossible d'initialiser le paiement." });
    }
};

/**
 * Valide une commande payée, après avoir vérifié que Stripe a encaissé exactement son total.
 * Le panier de l'utilisateur n'est vidé qu'à ce moment-là.
 * @param {Object} paymentIntent - Objet PaymentIntent transmis par Stripe
 */
const confirmPaidOrder = async (paymentIntent) => {
    const order = await orderModel.findOne({ paymentIntentId: paymentIntent.id });

    if (!order) {
        console.error(`Webhook Stripe : aucune commande pour le paiement ${paymentIntent.id}`);
        return;
    }

    // Stripe peut envoyer plusieurs fois le même événement
    if (order.paymentStatus === 'completed') {
        return;
    }

    const expectedCents = toCents(order.total);
    if (paymentIntent.amount_received !== expectedCents || paymentIntent.currency !== CURRENCY) {
        console.error(
            `Webhook Stripe : montant encaissé incohérent pour la commande ${order.orderNumber} ` +
            `(attendu ${expectedCents}, reçu ${paymentIntent.amount_received} ${paymentIntent.currency})`
        );
        return;
    }

    order.paymentStatus = 'completed';
    if (order.status === 'pending') {
        order.status = 'processing';
    }
    await order.save();

    await userModel.findByIdAndUpdate(order.userId, { shoppingCart: [] });
};

/**
 * Webhook Stripe : reçoit les événements de paiement et met à jour les commandes.
 * La signature est vérifiée avec STRIPE_WEBHOOK_SECRET ; le corps de la requête doit rester brut.
 * @param {Object} req - Corps brut + en-tête stripe-signature
 * @param {Object} res - 200 {received: true} | 400 signature invalide | 500 (Stripe renverra l'événement)
 */
const handleStripeWebhook = async (req, res) => {
    let event;

    try {
        event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], config.stripe_webhook_secret);
    } catch (err) {
        return res.status(400).send(`Webhook signature error: ${err.message}`);
    }

    try {
        const paymentIntent = event.data.object;

        if (event.type === 'payment_intent.succeeded') {
            await confirmPaidOrder(paymentIntent);
        } else if (event.type === 'payment_intent.payment_failed') {
            await orderModel.findOneAndUpdate(
                { paymentIntentId: paymentIntent.id, paymentStatus: 'pending' },
                { paymentStatus: 'failed', updatedAt: Date.now() }
            );
        }

        res.json({ received: true });
    } catch (error) {
        console.error('Stripe webhook error:', error.message);
        // Une réponse en erreur fait renvoyer l'événement par Stripe un peu plus tard
        res.status(500).json({ message: 'Erreur lors du traitement du webhook.' });
    }
};

module.exports = { createCheckout, handleStripeWebhook };
