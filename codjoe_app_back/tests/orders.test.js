/**
 * @file orders.test.js
 * @description Tests fonctionnels du tunnel de commande et de paiement.
 * Couvre : préparation du paiement (montant calculé côté serveur), création de commande,
 * webhook Stripe, lecture, mise à jour du statut et annulation.
 * Stripe est remplacé par un mock : aucun appel réseau n'est effectué.
 */

jest.mock('../services/stripeClient', () => ({
    paymentIntents: {
        create: jest.fn(),
        retrieve: jest.fn(),
        update: jest.fn()
    },
    webhooks: {
        constructEvent: jest.fn()
    }
}));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const app = require('../app');
const dbHandler = require('./helpers/dbHandler');
const stripe = require('../services/stripeClient');
const userModel = require('../models/userModel');
const orderModel = require('../models/orderModel');
const productModel = require('../models/productModel');
const config = require('../config');

// ----- Setup / Teardown -----

beforeAll(async () => {
    await dbHandler.connect();
});

afterEach(async () => {
    await dbHandler.clearDatabase();
    jest.resetAllMocks();
});

afterAll(async () => {
    await dbHandler.closeDatabase();
});

// ---- Données et helpers ----

const PAYMENT_INTENT_ID = 'pi_test123';

const shippingAddress = {
    firstName: 'Jean',
    lastName: 'Dupont',
    address: '12 rue des Lilas',
    city: 'Paris',
    country: 'France',
    postalCode: '75001'
};

const createProduct = (overrides = {}) => productModel.create({
    name: 'T-Shirt',
    price: '29.99',
    quantity: 10,
    mainImg: { data: Buffer.from('img'), contentType: 'image/jpeg' },
    imgs: [],
    soldOut: false,
    sizes: 'S,M,L',
    category: 'tops',
    ...overrides
});

const createUser = async ({ email = 'test@codjoe.com', role = 'user', shoppingCart = [] } = {}) => {
    const password = await bcrypt.hash('Secr3t!Pass', 10);
    return userModel.create({
        firstName: 'Test',
        lastName: 'User',
        email,
        password,
        country: 'France',
        birthday: new Date('1990-01-01'),
        role,
        shoppingCart
    });
};

const getToken = (user) => jwt.sign({ user: { id: user._id, role: user.role } }, config.key, { expiresIn: 3600 });

/** Panier de 2 T-Shirts à 29,99 € : sous-total 59,98 €, livraison 5,99 €, total 65,97 € (6597 centimes). */
const createUserWithCart = async (productOverrides = {}) => {
    const product = await createProduct(productOverrides);
    const user = await createUser({ shoppingCart: [{ productId: product._id, size: 'M', quantity: 2 }] });
    return { user, product, token: getToken(user) };
};

/** PaymentIntent simulé : préparé pour l'utilisateur et pas encore payé. */
const mockPaymentIntent = (user, overrides = {}) => {
    stripe.paymentIntents.retrieve.mockResolvedValue({
        id: PAYMENT_INTENT_ID,
        amount: 6597,
        status: 'requires_payment_method',
        metadata: { userId: String(user._id) },
        ...overrides
    });
};

const postOrder = (user, token, body = {}) => request(app)
    .post(`/api/users/${user._id}/orders/create`)
    .set('Authorization', `Bearer ${token}`)
    .send({ paymentIntentId: PAYMENT_INTENT_ID, shippingAddress, ...body });

/** Envoie un événement au webhook ; la vérification de signature Stripe est simulée. */
const sendWebhook = (event) => {
    stripe.webhooks.constructEvent.mockReturnValue(event);
    return request(app)
        .post('/api/webhook')
        .set('stripe-signature', 'signature-de-test')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify(event));
};

const paymentSucceeded = (amountReceived) => ({
    type: 'payment_intent.succeeded',
    data: { object: { id: PAYMENT_INTENT_ID, amount_received: amountReceived, currency: 'eur' } }
});

/** Commande payée insérée directement en base, pour les tests de lecture / statut / annulation. */
const createOrderInDb = (user, overrides = {}) => orderModel.create({
    userId: user._id,
    items: [{
        productId: new mongoose.Types.ObjectId(),
        productName: 'T-Shirt',
        productPrice: 29.99,
        size: 'M',
        quantity: 2,
        subtotal: 59.98
    }],
    subtotal: 59.98,
    shippingFee: 5.99,
    total: 65.97,
    paymentIntentId: 'pi_paid',
    paymentStatus: 'completed',
    ...overrides
});

// ================================================
// POST /api/users/:userID/checkout — préparation du paiement
// ================================================

describe('[FONCTIONNELS] POST /api/users/:userID/checkout', () => {

    test('Doit calculer le montant à partir des prix en base et créer le PaymentIntent', async () => {
        const { user, token } = await createUserWithCart();
        stripe.paymentIntents.create.mockResolvedValue({ id: PAYMENT_INTENT_ID, client_secret: 'pi_test123_secret_abc' });

        const res = await request(app)
            .post(`/api/users/${user._id}/checkout`)
            .set('Authorization', `Bearer ${token}`)
            .send({ amount: 1, total: 0.01 }); // montants falsifiés : doivent être ignorés

        expect(res.statusCode).toBe(201);
        expect(stripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({
            amount: 6597,
            currency: 'eur',
            metadata: { userId: String(user._id) }
        }));
        expect(res.body.clientSecret).toBe('pi_test123_secret_abc');
        expect(res.body.paymentIntentId).toBe(PAYMENT_INTENT_ID);
        expect(res.body.subtotal).toBe(59.98);
        expect(res.body.shippingFee).toBe(5.99);
        expect(res.body.total).toBe(65.97);
        expect(res.body.items[0]).toMatchObject({ productName: 'T-Shirt', productPrice: 29.99, quantity: 2, subtotal: 59.98 });
    });

    test('Doit retourner 400 si le panier est vide', async () => {
        const user = await createUser();

        const res = await request(app)
            .post(`/api/users/${user._id}/checkout`)
            .set('Authorization', `Bearer ${getToken(user)}`);

        expect(res.statusCode).toBe(400);
        expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

    test('Doit retourner 400 si un article du panier est épuisé', async () => {
        const { user, token } = await createUserWithCart({ soldOut: true });

        const res = await request(app)
            .post(`/api/users/${user._id}/checkout`)
            .set('Authorization', `Bearer ${token}`);

        expect(res.statusCode).toBe(400);
        expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

    test('Doit retourner 403 sans token', async () => {
        const { user } = await createUserWithCart();
        const res = await request(app).post(`/api/users/${user._id}/checkout`);
        expect(res.statusCode).toBe(403);
    });

    test("Doit retourner 403 pour le panier d'un autre utilisateur", async () => {
        const { user } = await createUserWithCart();
        const other = await createUser({ email: 'autre@codjoe.com' });

        const res = await request(app)
            .post(`/api/users/${user._id}/checkout`)
            .set('Authorization', `Bearer ${getToken(other)}`);

        expect(res.statusCode).toBe(403);
        expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

});

// ================================================
// POST /api/users/:userID/orders/create — enregistrement de la commande
// ================================================

describe('[FONCTIONNELS] POST /api/users/:userID/orders/create', () => {

    test('Doit créer une commande en attente avec les montants calculés par le serveur', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user);

        // Tentative de falsification : articles et montants envoyés par le client
        const res = await postOrder(user, token, {
            items: [{ productName: 'T-Shirt', productPrice: 0.01, size: 'M', quantity: 2, subtotal: 0.02 }],
            subtotal: 0.02,
            total: 0.01
        });

        expect(res.statusCode).toBe(201);
        expect(res.body.order.total).toBe(65.97);
        expect(res.body.order.items[0].productPrice).toBe(29.99);
        expect(res.body.order.paymentStatus).toBe('pending');
        expect(res.body.order.status).toBe('pending');
        expect(res.body.order.orderNumber).toMatch(/^COD-/);
        expect(res.body.amountUpdated).toBe(false);
        expect(stripe.paymentIntents.update).not.toHaveBeenCalled();
    });

    test('Ne doit pas vider le panier tant que le paiement n\'est pas confirmé', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user);

        await postOrder(user, token);

        const updatedUser = await userModel.findById(user._id);
        expect(updatedUser.shoppingCart.length).toBe(1);
    });

    test('Doit refuser un paiement préparé pour un autre utilisateur', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user, { metadata: { userId: String(new mongoose.Types.ObjectId()) } });

        const res = await postOrder(user, token);

        expect(res.statusCode).toBe(403);
        expect(await orderModel.countDocuments()).toBe(0);
    });

    test('Doit refuser un paiement déjà finalisé', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user, { status: 'succeeded' });

        const res = await postOrder(user, token);

        expect(res.statusCode).toBe(409);
        expect(await orderModel.countDocuments()).toBe(0);
    });

    test('Doit mettre à jour le montant Stripe si le panier a changé', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user, { amount: 1999 });

        const res = await postOrder(user, token);

        expect(res.statusCode).toBe(201);
        expect(res.body.amountUpdated).toBe(true);
        expect(stripe.paymentIntents.update).toHaveBeenCalledWith(PAYMENT_INTENT_ID, { amount: 6597 });
    });

    test('Doit réutiliser la commande lors d\'un nouvel essai sur le même paiement', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user);

        const first = await postOrder(user, token);
        const second = await postOrder(user, token);

        expect(first.statusCode).toBe(201);
        expect(second.statusCode).toBe(200);
        expect(second.body.order._id).toBe(first.body.order._id);
        expect(await orderModel.countDocuments()).toBe(1);
    });

    test('Doit retourner 400 si l\'adresse de livraison est incomplète', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user);

        const res = await postOrder(user, token, { shippingAddress: { firstName: 'Jean' } });

        expect(res.statusCode).toBe(400);
        expect(res.body.errors).toBeDefined();
        expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
    });

    test('Doit retourner 403 sans token', async () => {
        const { user } = await createUserWithCart();
        const res = await request(app)
            .post(`/api/users/${user._id}/orders/create`)
            .send({ paymentIntentId: PAYMENT_INTENT_ID, shippingAddress });
        expect(res.statusCode).toBe(403);
    });

});

// ================================================
// POST /api/webhook — confirmation du paiement par Stripe
// ================================================

describe('[FONCTIONNELS] POST /api/webhook', () => {

    test('Doit valider la commande et vider le panier quand Stripe confirme le montant exact', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user);
        await postOrder(user, token);

        const res = await sendWebhook(paymentSucceeded(6597));

        expect(res.statusCode).toBe(200);
        const order = await orderModel.findOne({ paymentIntentId: PAYMENT_INTENT_ID });
        expect(order.paymentStatus).toBe('completed');
        expect(order.status).toBe('processing');
        const updatedUser = await userModel.findById(user._id);
        expect(updatedUser.shoppingCart.length).toBe(0);
    });

    test('Ne doit pas valider la commande si le montant encaissé est différent', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user);
        await postOrder(user, token);

        const res = await sendWebhook(paymentSucceeded(1));

        expect(res.statusCode).toBe(200);
        const order = await orderModel.findOne({ paymentIntentId: PAYMENT_INTENT_ID });
        expect(order.paymentStatus).toBe('pending');
        const updatedUser = await userModel.findById(user._id);
        expect(updatedUser.shoppingCart.length).toBe(1);
    });

    test('Doit marquer le paiement en échec', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user);
        await postOrder(user, token);

        const res = await sendWebhook({
            type: 'payment_intent.payment_failed',
            data: { object: { id: PAYMENT_INTENT_ID } }
        });

        expect(res.statusCode).toBe(200);
        const order = await orderModel.findOne({ paymentIntentId: PAYMENT_INTENT_ID });
        expect(order.paymentStatus).toBe('failed');
    });

    test('Doit retourner 400 si la signature Stripe est invalide', async () => {
        const { user, token } = await createUserWithCart();
        mockPaymentIntent(user);
        await postOrder(user, token);

        stripe.webhooks.constructEvent.mockImplementation(() => {
            throw new Error('No signatures found matching the expected signature');
        });
        const res = await request(app)
            .post('/api/webhook')
            .set('stripe-signature', 'fausse-signature')
            .set('Content-Type', 'application/json')
            .send(JSON.stringify(paymentSucceeded(6597)));

        expect(res.statusCode).toBe(400);
        const order = await orderModel.findOne({ paymentIntentId: PAYMENT_INTENT_ID });
        expect(order.paymentStatus).toBe('pending');
    });

});

// ================================================
// GET /api/users/:userID/orders
// ================================================

describe('[FONCTIONNELS] GET /api/users/:userID/orders', () => {

    test('Doit retourner les commandes d\'un utilisateur', async () => {
        const user = await createUser();
        await createOrderInDb(user);

        const res = await request(app)
            .get(`/api/users/${user._id}/orders`)
            .set('Authorization', `Bearer ${getToken(user)}`);

        expect(res.statusCode).toBe(200);
        expect(res.body.data.length).toBe(1);
        expect(res.body.count).toBe(1);
    });

    test('Doit retourner 403 sans token', async () => {
        const user = await createUser();
        const res = await request(app).get(`/api/users/${user._id}/orders`);
        expect(res.statusCode).toBe(403);
    });

});

// ================================================
// PUT /api/orders/:orderID/status
// ================================================

describe('[FONCTIONNELS] PUT /api/orders/:orderID/status', () => {

    test('Doit mettre à jour le statut de la commande (admin uniquement)', async () => {
        const user = await createUser();
        const admin = await createUser({ email: 'admin@codjoe.com', role: 'admin' });
        const order = await createOrderInDb(user);

        const res = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set('Authorization', `Bearer ${getToken(admin)}`)
            .send({ status: 'shipped' });

        expect(res.statusCode).toBe(200);
        expect(res.body.order.status).toBe('shipped');
    });

    test('Doit retourner 403 si un utilisateur non-admin tente de mettre à jour le statut', async () => {
        const user = await createUser();
        const order = await createOrderInDb(user);

        const res = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set('Authorization', `Bearer ${getToken(user)}`)
            .send({ status: 'shipped' });

        expect(res.statusCode).toBe(403);
    });

    test('Doit retourner 400 avec un statut invalide', async () => {
        const user = await createUser();
        const admin = await createUser({ email: 'admin@codjoe.com', role: 'admin' });
        const order = await createOrderInDb(user);

        const res = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set('Authorization', `Bearer ${getToken(admin)}`)
            .send({ status: 'invalide' });

        expect(res.statusCode).toBe(400);
    });

});

// ================================================
// PUT /api/orders/:orderID/cancel
// ================================================

describe('[FONCTIONNELS] PUT /api/orders/:orderID/cancel', () => {

    test('Doit annuler une commande en attente', async () => {
        const user = await createUser();
        const order = await createOrderInDb(user);

        const res = await request(app)
            .put(`/api/orders/${order._id}/cancel`)
            .set('Authorization', `Bearer ${getToken(user)}`);

        expect(res.statusCode).toBe(200);
        expect(res.body.order.status).toBe('cancelled');
    });

    test('Ne doit pas annuler une commande expédiée', async () => {
        const user = await createUser();
        const order = await createOrderInDb(user, { status: 'shipped' });

        const res = await request(app)
            .put(`/api/orders/${order._id}/cancel`)
            .set('Authorization', `Bearer ${getToken(user)}`);

        expect(res.statusCode).toBe(400);
    });

});
