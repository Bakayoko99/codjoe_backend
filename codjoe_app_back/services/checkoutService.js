/**
 * @module checkoutService
 * @description Calcul du contenu et du montant d'une commande à partir du panier enregistré en base.
 * Les prix viennent toujours de la base de données, jamais du client : un utilisateur ne peut
 * donc pas modifier le montant qu'il paie en changeant la requête envoyée au serveur.
 */

const userModel = require('../models/userModel');
const productModel = require('../models/productModel');

/** Frais de livraison, en centimes (5,99 €). */
const SHIPPING_FEE_CENTS = 599;

/** Devise des paiements Stripe. */
const CURRENCY = 'eur';

/**
 * Erreur métier du tunnel de paiement, porteuse du code HTTP à renvoyer au client.
 */
class CheckoutError extends Error {
    /**
     * @param {number} status - Code HTTP
     * @param {string} message - Message destiné à l'utilisateur
     */
    constructor(status, message) {
        super(message);
        this.name = 'CheckoutError';
        this.status = status;
    }
}

/**
 * Convertit un montant en euros (nombre ou chaîne, « 29.99 » ou « 29,99 ») en centimes entiers.
 * Stripe attend des montants entiers en centimes ; travailler en centimes évite aussi les
 * erreurs d'arrondi des nombres à virgule.
 * @param {number|string} amount - Montant en euros
 * @returns {number} Montant en centimes, ou NaN si le montant est invalide
 */
const toCents = (amount) => {
    const value = Number(String(amount).trim().replace(',', '.'));
    return Number.isFinite(value) ? Math.round(value * 100) : NaN;
};

/**
 * Construit le récapitulatif de commande (articles, sous-total, livraison, total) à partir
 * du panier de l'utilisateur et des prix actuels des produits en base.
 * @param {string} userID - Identifiant de l'utilisateur
 * @returns {Promise<{items: Object[], subtotal: number, shippingFee: number, total: number, totalCents: number}>}
 *          Montants en euros, plus le total en centimes pour Stripe
 * @throws {CheckoutError} 404 si l'utilisateur n'existe pas ; 400 si le panier est vide
 *         ou contient un article indisponible
 */
const buildCheckoutFromCart = async (userID) => {
    const user = await userModel.findById(userID).select('shoppingCart').lean();
    if (!user) {
        throw new CheckoutError(404, 'Utilisateur introuvable.');
    }

    const cart = user.shoppingCart || [];
    if (cart.length === 0) {
        throw new CheckoutError(400, 'Votre panier est vide.');
    }

    // Une seule requête pour tous les produits du panier, sans les images (inutiles ici)
    const productIds = cart.map((item) => item.productId);
    const products = await productModel
        .find({ _id: { $in: productIds } })
        .select('name price soldOut')
        .lean();
    const productsById = new Map(products.map((product) => [String(product._id), product]));

    let subtotalCents = 0;

    const items = cart.map((cartItem) => {
        const product = productsById.get(String(cartItem.productId));
        const unitCents = product ? toCents(product.price) : NaN;

        if (!product || product.soldOut || !(unitCents > 0)) {
            const name = product ? ` : ${product.name}` : '';
            throw new CheckoutError(400, `Un article de votre panier n'est plus disponible${name}.`);
        }
        if (!Number.isInteger(cartItem.quantity) || cartItem.quantity < 1) {
            throw new CheckoutError(400, `Quantité invalide pour l'article ${product.name}.`);
        }

        const lineCents = unitCents * cartItem.quantity;
        subtotalCents += lineCents;

        return {
            productId: product._id,
            productName: product.name,
            productPrice: unitCents / 100,
            size: cartItem.size,
            quantity: cartItem.quantity,
            subtotal: lineCents / 100
        };
    });

    const totalCents = subtotalCents + SHIPPING_FEE_CENTS;

    return {
        items,
        subtotal: subtotalCents / 100,
        shippingFee: SHIPPING_FEE_CENTS / 100,
        total: totalCents / 100,
        totalCents
    };
};

module.exports = { buildCheckoutFromCart, toCents, CheckoutError, CURRENCY, SHIPPING_FEE_CENTS };
