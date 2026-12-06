const express = require("express");
const axios = require("axios");

const router = express.Router();

const {
    DARAJA_ENV = "production",
    DARAJA_CONSUMER_KEY,
    DARAJA_CONSUMER_SECRET,
    DARAJA_SHORTCODE,
    DARAJA_TILL_NUMBER,
    DARAJA_PASSKEY,
    DARAJA_TRANSACTION_TYPE = "CustomerBuyGoodsOnline",
    DARAJA_CALLBACK_URL
} = process.env;

const DARAJA_BASE_URL =
    DARAJA_ENV === "sandbox"
        ? "https://sandbox.safaricom.co.ke"
        : "https://api.safaricom.co.ke";

if (
    !DARAJA_CONSUMER_KEY ||
    !DARAJA_CONSUMER_SECRET ||
    !DARAJA_SHORTCODE ||
    !DARAJA_PASSKEY ||
    !DARAJA_CALLBACK_URL
) {
    console.warn(
        "Daraja credentials missing. Check DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET, DARAJA_SHORTCODE, DARAJA_PASSKEY, and DARAJA_CALLBACK_URL in .env"
    );
}

// Basic phone sanity check: 2547XXXXXXXX or 2541XXXXXXXX
function isValidKenyanPhone(phone) {
    return typeof phone === "string" && /^254(7|1)\d{8}$/.test(phone);
}

// Format timestamp as YYYYMMDDHHmmss in EAT (Africa/Nairobi)
function getDarajaTimestamp() {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Africa/Nairobi",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
    });

    const parts = formatter.formatToParts(now).reduce((acc, part) => {
        acc[part.type] = part.value;
        return acc;
    }, {});

    return `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`;
}

function generateDarajaPassword(shortcode, passkey, timestamp) {
    return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
}

async function getDarajaAccessToken() {
    const auth = Buffer.from(
        `${DARAJA_CONSUMER_KEY}:${DARAJA_CONSUMER_SECRET}`
    ).toString("base64");

    const response = await axios.get(
        `${DARAJA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
        {
            headers: {
                Authorization: `Basic ${auth}`
            },
            timeout: 15000
        }
    );

    if (!response.data || !response.data.access_token) {
        throw new Error("Failed to obtain Daraja OAuth access token");
    }

    return response.data.access_token;
}

router.post("/stk-push", async (req, res) => {
    try {
        const { phone_number, amount } = req.body;

        if (!phone_number || !amount) {
            return res.status(400).json({
                success: false,
                message: "Phone number and amount are required"
            });
        }

        const phone = String(phone_number).replace(/\D/g, "");
        if (!isValidKenyanPhone(phone)) {
            return res.status(400).json({
                success: false,
                message: "Invalid phone number. Use format 2547XXXXXXXX or 2541XXXXXXXX."
            });
        }

        const numericAmount = Number(amount);
        if (!Number.isInteger(numericAmount) || numericAmount < 1) {
            return res.status(400).json({
                success: false,
                message: "Amount must be a positive whole number (KES)."
            });
        }

        const externalReference = `TXN-${Date.now()}-${Math.random()
            .toString(36)
            .slice(2, 8)
            .toUpperCase()}`;

        const timestamp = getDarajaTimestamp();
        const password = generateDarajaPassword(
            DARAJA_SHORTCODE,
            DARAJA_PASSKEY,
            timestamp
        );
        const accessToken = await getDarajaAccessToken();

        // For CustomerBuyGoodsOnline, PartyB is typically the Till Number; fallback to Shortcode
        const partyB = DARAJA_TILL_NUMBER || DARAJA_SHORTCODE;

        const payload = {
            BusinessShortCode: DARAJA_SHORTCODE,
            Password: password,
            Timestamp: timestamp,
            TransactionType: DARAJA_TRANSACTION_TYPE,
            Amount: numericAmount,
            PartyA: phone,
            PartyB: partyB,
            PhoneNumber: phone,
            CallBackURL: DARAJA_CALLBACK_URL,
            AccountReference: externalReference,
            TransactionDesc: "Wallet Deposit"
        };

        const response = await axios.post(
            `${DARAJA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
            payload,
            {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                },
                timeout: 30000
            }
        );

        console.log(
            `STK push queued | ref=${externalReference} | phone=${phone} | amount=${numericAmount} | checkoutId=${response.data.CheckoutRequestID}`
        );

        return res.json({
            success: true,
            message: "STK Push sent successfully. Check your phone and enter your M-Pesa PIN.",
            data: {
                external_reference: externalReference,
                merchant_request_id: response.data.MerchantRequestID || null,
                checkout_request_id: response.data.CheckoutRequestID || null,
                response_code: response.data.ResponseCode || null,
                response_description: response.data.ResponseDescription || null,
                status: response.data.ResponseCode === "0" ? "PENDING" : "FAILED"
            }
        });
    } catch (error) {
        const status = error.response ? error.response.status : 500;
        const errorMessage =
            error.response &&
            error.response.data &&
            (error.response.data.errorMessage ||
                error.response.data.ResponseDescription ||
                error.response.data.message);

        console.error("STK ERROR:", errorMessage || error.message);

        return res.status(status === 400 ? 400 : 500).json({
            success: false,
            message: errorMessage || "Payment initiation failed"
        });
    }
});

async function handleDarajaCallback(req, res) {
    console.log("Daraja Callback:", JSON.stringify(req.body));

    try {
        const stkCallback =
            req.body && req.body.Body && req.body.Body.stkCallback
                ? req.body.Body.stkCallback
                : null;

        if (stkCallback) {
            const {
                MerchantRequestID,
                CheckoutRequestID,
                ResultCode,
                ResultDesc,
                CallbackMetadata
            } = stkCallback;

            // ResultCode === 0 means payment succeeded
            if (ResultCode === 0) {
                const items = (CallbackMetadata && CallbackMetadata.Item) || [];
                const metadata = items.reduce((acc, item) => {
                    acc[item.Name] = item.Value;
                    return acc;
                }, {});

                console.log("Payment succeeded:", {
                    MerchantRequestID,
                    CheckoutRequestID,
                    amount: metadata.Amount,
                    mpesaReceiptNumber: metadata.MpesaReceiptNumber,
                    phoneNumber: metadata.PhoneNumber,
                    transactionDate: metadata.TransactionDate
                });

                // TODO: Match CheckoutRequestID / transaction record and credit user balance
            } else {
                console.log("Payment not completed:", {
                    MerchantRequestID,
                    CheckoutRequestID,
                    ResultCode,
                    ResultDesc
                });
            }
        }

        res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (err) {
        console.error("Callback processing error:", err.message);
        res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
    }
}

// Primary callback route matching DARAJA_CALLBACK_URL (.../api/payhero/callback)
router.post("/callback", handleDarajaCallback);
// Backward-compatible alias
router.post("/payhero-callback", handleDarajaCallback);

module.exports = router;