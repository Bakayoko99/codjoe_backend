const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const swaggerUi = require('swagger-ui-express');
const swaggerSpec = require('./docs/swagger');
const dotenv = require('dotenv');
dotenv.config();
const config = require('./config');
const webhookRoute = require('./routes/webhookRoute');

const app = express();

// Sécurité HTTP — headers de protection (C23)
app.use(helmet());

// Journalisation HTTP — format 'combined' pour les logs de production (C23)
const logFormat = process.env.NODE_ENV === 'test' ? 'dev' : 'combined';
app.use(morgan(logFormat));

// Webhook Stripe (C29) — déclaré avant express.json() : la vérification de signature exige le corps brut
app.use('/api/webhook', webhookRoute);

app.use(express.json());
app.use(cors());

// Documentation API — accessible sur /api/docs
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    customSiteTitle: 'CodJoe API Docs',
    customCss: '.swagger-ui .topbar { background-color: #1a1a2e; }'
}));

// Endpoint pour obtenir le JSON OpenAPI brut
app.get('/api/docs.json', (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.send(swaggerSpec);
});

const categoryRoute = require('./routes/categoryRoute');
const productRoute = require('./routes/productRoute');
const userRoute = require('./routes/userRoute');
const authRoute = require('./routes/authRoute');
const orderRoute = require('./routes/orderRoute');

app.get('/api/codjoe', (req, res) => {
    res.json('Hello World from CodJoe App server !');
});

app.get('/api/config', (req, res) => {
    res.send({
        stripePublicKey: config.stripe_pc_key
    });
});

// Le paiement est préparé par POST /api/users/:userID/checkout (montant calculé côté serveur)

app.use('/api/auth', authRoute);
app.use('/api/categories', categoryRoute);
app.use('/api/products', productRoute);
app.use('/api/users', userRoute);
app.use('/api', orderRoute);

module.exports = app;
