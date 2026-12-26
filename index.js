 const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const axios = require("axios");
const polyline = require("polyline");
const crypto = require("crypto");
const { RtcTokenBuilder, RtcRole } = require("agora-token");

const app = express();

app.use(cors());
app.use(express.json());

/* =======================================================
   🔥 FIREBASE INIT
======================================================= */
const serviceAccount = JSON.parse(
  process.env.FIREBASE_KEY
);

admin.initializeApp({
  credential: admin.credential.cert(
    serviceAccount
  ),
  databaseURL:
    process.env.RTDB_URL
});

const db = admin.firestore();
const rtdb = admin.database();

db.settings({
  ignoreUndefinedProperties: true
});

/* =======================================================
   HELPERS
======================================================= */
const val = (x) => x ?? "";

const now = () =>
  admin.firestore.FieldValue.serverTimestamp();

/* =======================================================
   🔔 PUSH NOTIFICATION HELPER (NEW)
   Fire-and-forget FCM send. Never throws.
======================================================= */
async function sendPushNotification(fcmToken, title, body, data = {}) {
  if (!fcmToken) return;
  try {
    await admin.messaging().send({
      token: fcmToken,
      notification: { title, body },
      data,
      // High priority + the "new_orders" (IMPORTANCE_HIGH) channel created by the native kit,
      // so the phone shows a banner at the top of the screen instead of a silent tray icon.
      android: { priority: "high", notification: { channelId: "new_orders", priority: "high", defaultSound: true } }
    });
    console.log(`Push sent: "${title}"`);
  } catch (e) {
    console.log('push error', e?.message || e);
  }
}

/* =======================================================
   🗺️ ORS ROUTING HELPER FUNCTIONS (FIX 1 APPLIED)
======================================================= */

/**
 * Get route data from OpenRouteService with optional stops
 * @param {number} startLat - Starting latitude
 * @param {number} startLng - Starting longitude
 * @param {number} endLat - Ending latitude
 * @param {number} endLng - Ending longitude
 * @param {Array} stops - Optional array of {lat, lng} waypoints
 * @returns {Promise<Object>} - Route data with distanceKm, durationMinutes, geometry
 */
// When ORS says "too many requests" / "quota used up" / "bad key", stop calling it for a while
// so every request does not wait for a refusal. The OSRM fallback below takes over meanwhile.
let orsBlockedUntil = 0;

async function getRouteData(startLat, startLng, endLat, endLng, stops = []) {
  try {
    if (Date.now() < orsBlockedUntil) return null;
    const ORS_API_KEY = process.env.ORS_API_KEY;
    if (!ORS_API_KEY) {
      console.error("ORS_API_KEY not configured");
      return null;
    }

    // Build coordinates: pickup → valid stops → destination
    const validStops = (stops || []).filter(
      s => s && s.lat && s.lng && Number(s.lat) !== 0 && Number(s.lng) !== 0
    );

    const coordinates = [
      [startLng, startLat],
      ...validStops.map(s => [Number(s.lng), Number(s.lat)]),
      [endLng, endLat]
    ];

    const response = await axios.post(
      "https://api.openrouteservice.org/v2/directions/driving-car/geojson",
      { coordinates },
      {
        headers: {
          "Authorization": ORS_API_KEY,
          "Content-Type": "application/json"
        },
        timeout: 8000
      }
    );

    if (response.data && response.data.features && response.data.features[0]) {
      const feature = response.data.features[0];
      const summary = feature.properties.summary;
      const geometry = feature.geometry.coordinates; // [lng, lat] pairs from ORS

      // polyline.encode expects [[lat, lng], ...]
      const latLngPairs = geometry.map(coord => [coord[1], coord[0]]);
      const encoded = polyline.encode(latLngPairs);

      console.log(`ORS success: ${Math.round(summary.distance / 1000 * 10) / 10}km, polyline length: ${encoded?.length}`);

      return {
        distanceKm: Math.round(summary.distance / 100) / 10,
        durationMinutes: Math.round(summary.duration / 60),
        geometry,
        encodedPolyline: encoded || null
      };
    }

    return null;
  } catch (error) {
    const status = error.response?.status;
    console.error("getRouteData error:", status, error.response?.data?.error?.message || error.message);
    if (status === 429) {
      // free plan: 40 requests/minute and 2000/day. Back off 60s (a daily limit resets at 00:00 UTC).
      orsBlockedUntil = Date.now() + 60 * 1000;
      console.error("ORS rate/quota limit hit - routing falls back to OSRM for 60s");
    } else if (status === 401 || status === 403) {
      orsBlockedUntil = Date.now() + 5 * 60 * 1000;
      console.error("ORS key rejected or quota exhausted - check ORS_API_KEY / dashboard");
    }
    return null;
  }
}

/** Second routing source used only when ORS fails. Public OSRM demo server: free, no key, best-effort. */
async function getRouteDataOsrm(startLat, startLng, endLat, endLng, stops = []) {
  try {
    const validStops = (stops || []).filter(
      s => s && s.lat && s.lng && Number(s.lat) !== 0 && Number(s.lng) !== 0
    );
    const pts = [
      [startLng, startLat],
      ...validStops.map(s => [Number(s.lng), Number(s.lat)]),
      [endLng, endLat]
    ];
    const path = pts.map(p => `${p[0]},${p[1]}`).join(";");
    const r = await axios.get(
      `https://router.project-osrm.org/route/v1/driving/${path}`,
      { params: { overview: "full", geometries: "geojson" }, timeout: 8000 }
    );
    const route = r.data && r.data.routes && r.data.routes[0];
    if (!route || !route.geometry || !Array.isArray(route.geometry.coordinates)) return null;
    const geometry = route.geometry.coordinates;
    const encoded = polyline.encode(geometry.map(c => [c[1], c[0]]));
    console.log(`OSRM fallback success: ${Math.round(route.distance / 100) / 10}km`);
    return {
      distanceKm: Math.round(route.distance / 100) / 10,
      durationMinutes: Math.round(route.duration / 60),
      geometry,
      encodedPolyline: encoded || null
    };
  } catch (error) {
    console.error("getRouteDataOsrm error:", error.response?.status, error.message);
    return null;
  }
}

/**
 * Get route data with fallback to haversine if ORS fails
 * Now passes stops through
 */
async function getRouteDataWithFallback(startLat, startLng, endLat, endLng, stops = []) {
  const orsData = await getRouteData(startLat, startLng, endLat, endLng, stops);
  if (orsData) return orsData;

  const osrmData = await getRouteDataOsrm(startLat, startLng, endLat, endLng, stops);
  if (osrmData) return osrmData;

  // Fallback to haversine (no polyline available)
  const distanceKm = haversine(startLat, startLng, endLat, endLng);
  const durationMinutes = Math.max(2, Math.round(distanceKm * 2));
  return {
    distanceKm: Math.round(distanceKm * 10) / 10,
    durationMinutes,
    geometry: null,
    encodedPolyline: null
  };
}

/* =======================================================
   🔥 RATING HELPER FUNCTIONS
======================================================= */
/**
 * Calculate new weighted average rating
 * @param {number} currentRating - Current average rating
 * @param {number} currentReviewCount - Current number of reviews
 * @param {number} newRating - New rating to add (1-5)
 * @returns {number} - New weighted average rating
 */
function calculateNewAverageRating(currentRating, currentReviewCount, newRating) {
  // Handle edge case when reviewCount is 0
  if (currentReviewCount === 0) {
    return newRating;
  }
  
  // Weighted average formula: ((oldRating × oldReviewCount) + newRating) / newReviewCount
  const newReviewCount = currentReviewCount + 1;
  const totalRatingSum = (currentRating * currentReviewCount) + newRating;
  const newAverage = totalRatingSum / newReviewCount;
  
  // Round to 2 decimal places for cleaner storage
  return Math.round(newAverage * 100) / 100;
}

/**
 * Validate rating value
 * @param {number} rating - Rating to validate
 * @returns {boolean} - True if valid
 */
function isValidRating(rating) {
  return typeof rating === 'number' && rating >= 1 && rating <= 5;
}

/**
 * Check if order has already been rated by user
 * @param {string} orderId - Order ID
 * @param {string} type - 'driver' or 'store'
 * @returns {Promise<boolean>} - True if already rated
 */
async function isAlreadyRated(orderId, type) {
  try {
    const ratingDoc = await db
      .collection("ratings")
      .doc(orderId)
      .get();
    
    if (ratingDoc.exists) {
      const data = ratingDoc.data();
      if (type === 'driver' && data.driverRated) return true;
      if (type === 'store' && data.storeRated) return true;
    }
    return false;
  } catch (error) {
    console.log("isAlreadyRated error:", error);
    return false;
  }
}

/**
 * Mark order as rated for specific type
 * @param {string} orderId - Order ID
 * @param {string} type - 'driver' or 'store'
 * @param {Object} ratingData - Rating details to store
 */
async function markOrderAsRated(orderId, type, ratingData) {
  try {
    const ratingRef = db.collection("ratings").doc(orderId);
    const ratingDoc = await ratingRef.get();
    
    const updateData = {};
    if (type === 'driver') {
      updateData.driverRated = true;
      updateData.driverRating = ratingData.rating;
      updateData.driverFeedback = ratingData.feedback || '';
      updateData.driverRatedAt = now();
    } else if (type === 'store') {
      updateData.storeRated = true;
      updateData.storeRating = ratingData.rating;
      updateData.storeFeedback = ratingData.feedback || '';
      updateData.storeRatedAt = now();
    }
    
    updateData.updatedAt = now();
    
    if (ratingDoc.exists) {
      await ratingRef.update(updateData);
    } else {
      await ratingRef.set({
        orderId,
        ...updateData,
        createdAt: now()
      });
    }
  } catch (error) {
    console.log("markOrderAsRated error:", error);
    throw error;
  }
}

/* =======================================================
   🔥 RATINGS ENDPOINTS
======================================================= */

/* =======================================================
   POST /api/ratings/driver
   Submit rating for a driver
   Body: { driverId, orderId, rating, feedback }
======================================================= */
app.post("/api/ratings/driver", async (req, res) => {
  try {
    const body = req.body || {};
    const driverId = val(body.driverId);
    const orderId = val(body.orderId);
    const rating = Number(body.rating);
    const feedback = val(body.feedback);

    // Validation
    if (!driverId) {
      return res.status(400).json({
        success: false,
        error: "Missing driverId"
      });
    }

    if (!orderId) {
      return res.status(400).json({
        success: false,
        error: "Missing orderId"
      });
    }

    if (!isValidRating(rating)) {
      return res.status(400).json({
        success: false,
        error: "Rating must be a number between 1 and 5"
      });
    }

    // Check if order exists
    const orderRef = db.collection("orders").doc(orderId);
    const orderDoc = await orderRef.get();
    
    if (!orderDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "Order not found"
      });
    }

    // Check if driver already rated for this order
    const alreadyRated = await isAlreadyRated(orderId, 'driver');
    if (alreadyRated) {
      return res.status(400).json({
        success: false,
        error: "Driver already rated for this order"
      });
    }

    // Get current driver document
    const driverRef = db.collection("drivers").doc(driverId);
    const driverDoc = await driverRef.get();

    if (!driverDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "Driver not found"
      });
    }

    const driverData = driverDoc.data() || {};
    let currentRating = driverData.rating || 0;
    let currentReviewCount = driverData.reviewCount || 0;

    // Calculate new average rating
    const newRating = calculateNewAverageRating(currentRating, currentReviewCount, rating);
    const newReviewCount = currentReviewCount + 1;

    // Update driver document
    await driverRef.update({
      rating: newRating,
      reviewCount: newReviewCount,
      updatedAt: now()
    });

    // Store feedback in a subcollection (optional but good for analytics)
    if (feedback && feedback.trim().length > 0) {
      await driverRef.collection("reviews").add({
        orderId,
        rating,
        feedback: feedback.trim(),
        createdAt: now()
      });
    }

    // Mark order as rated for driver
    await markOrderAsRated(orderId, 'driver', { rating, feedback });

    // Also update the order to indicate driver rating is complete
    await orderRef.update({
      driverRated: true,
      driverRating: rating,
      driverRatingSubmittedAt: now()
    });

    console.log(`Driver ${driverId} rated ${rating} for order ${orderId}. New avg: ${newRating} (${newReviewCount} reviews)`);

    return res.json({
      success: true,
      data: {
        driverId,
        orderId,
        rating,
        newAverageRating: newRating,
        totalReviews: newReviewCount
      }
    });

  } catch (error) {
    console.error("Error in /api/ratings/driver:", error);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/* =======================================================
   POST /api/ratings/store
   Submit rating for a store
   Body: { storeId, orderId, rating, feedback }
======================================================= */
app.post("/api/ratings/store", async (req, res) => {
  try {
    const body = req.body || {};
    const storeId = val(body.storeId);
    const orderId = val(body.orderId);
    const rating = Number(body.rating);
    const feedback = val(body.feedback);

    // Validation
    if (!storeId) {
      return res.status(400).json({
        success: false,
        error: "Missing storeId"
      });
    }

    if (!orderId) {
      return res.status(400).json({
        success: false,
        error: "Missing orderId"
      });
    }

    if (!isValidRating(rating)) {
      return res.status(400).json({
        success: false,
        error: "Rating must be a number between 1 and 5"
      });
    }

    // Check if order exists
    const orderRef = db.collection("orders").doc(orderId);
    const orderDoc = await orderRef.get();
    
    if (!orderDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "Order not found"
      });
    }

    // Check if store already rated for this order
    const alreadyRated = await isAlreadyRated(orderId, 'store');
    if (alreadyRated) {
      return res.status(400).json({
        success: false,
        error: "Store already rated for this order"
      });
    }

    // Get current store document
    const storeRef = db.collection("stores").doc(storeId);
    const storeDoc = await storeRef.get();

    if (!storeDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "Store not found"
      });
    }

    const storeData = storeDoc.data() || {};
    let currentRating = storeData.rating || 0;
    let currentReviewCount = storeData.reviewCount || 0;

    // Calculate new average rating
    const newRating = calculateNewAverageRating(currentRating, currentReviewCount, rating);
    const newReviewCount = currentReviewCount + 1;

    // Update store document
    await storeRef.update({
      rating: newRating,
      reviewCount: newReviewCount,
      updatedAt: now()
    });

    // Store feedback in a subcollection (optional but good for analytics)
    if (feedback && feedback.trim().length > 0) {
      await storeRef.collection("reviews").add({
        orderId,
        rating,
        feedback: feedback.trim(),
        createdAt: now()
      });
    }

    // Mark order as rated for store
    await markOrderAsRated(orderId, 'store', { rating, feedback });

    // Also update the order to indicate store rating is complete
    await orderRef.update({
      storeRated: true,
      storeRating: rating,
      storeRatingSubmittedAt: now()
    });

    console.log(`Store ${storeId} rated ${rating} for order ${orderId}. New avg: ${newRating} (${newReviewCount} reviews)`);

    return res.json({
      success: true,
      data: {
        storeId,
        orderId,
        rating,
        newAverageRating: newRating,
        totalReviews: newReviewCount
      }
    });

  } catch (error) {
    console.error("Error in /api/ratings/store:", error);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/* =======================================================
   GET /api/ratings/driver/:driverId
   Get driver's rating and review count
======================================================= */
app.get("/api/ratings/driver/:driverId", async (req, res) => {
  try {
    const driverId = req.params.driverId;
    
    if (!driverId) {
      return res.status(400).json({
        success: false,
        error: "Missing driverId"
      });
    }

    const driverDoc = await db.collection("drivers").doc(driverId).get();
    
    if (!driverDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "Driver not found"
      });
    }

    const driverData = driverDoc.data() || {};
    
    return res.json({
      success: true,
      data: {
        driverId,
        rating: driverData.rating || 0,
        reviewCount: driverData.reviewCount || 0
      }
    });

  } catch (error) {
    console.error("Error in GET /api/ratings/driver/:driverId:", error);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/* =======================================================
   GET /api/ratings/store/:storeId
   Get store's rating and review count
======================================================= */
app.get("/api/ratings/store/:storeId", async (req, res) => {
  try {
    const storeId = req.params.storeId;
    
    if (!storeId) {
      return res.status(400).json({
        success: false,
        error: "Missing storeId"
      });
    }

    const storeDoc = await db.collection("stores").doc(storeId).get();
    
    if (!storeDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "Store not found"
      });
    }

    const storeData = storeDoc.data() || {};
    
    return res.json({
      success: true,
      data: {
        storeId,
        rating: storeData.rating || 0,
        reviewCount: storeData.reviewCount || 0
      }
    });

  } catch (error) {
    console.error("Error in GET /api/ratings/store/:storeId:", error);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/* =======================================================
   GET /api/ratings/check-order/:orderId
   Check if an order has been rated
======================================================= */
app.get("/api/ratings/check-order/:orderId", async (req, res) => {
  try {
    const orderId = req.params.orderId;
    
    if (!orderId) {
      return res.status(400).json({
        success: false,
        error: "Missing orderId"
      });
    }

    const ratingDoc = await db.collection("ratings").doc(orderId).get();
    
    if (!ratingDoc.exists) {
      return res.json({
        success: true,
        data: {
          orderId,
          driverRated: false,
          storeRated: false
        }
      });
    }

    const data = ratingDoc.data();
    
    return res.json({
      success: true,
      data: {
        orderId,
        driverRated: data.driverRated || false,
        storeRated: data.storeRated || false,
        driverRating: data.driverRating || null,
        storeRating: data.storeRating || null
      }
    });

  } catch (error) {
    console.error("Error in GET /api/ratings/check-order/:orderId:", error);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/* =======================================================
   🗺️ NEW ENDPOINT: GET ROUTE
   POST /getRoute
   Body: { startLat, startLng, endLat, endLng }
======================================================= */
app.post("/getRoute", async (req, res) => {
  try {
    const body = req.body || {};
    const startLat = Number(body.startLat);
    const startLng = Number(body.startLng);
    const endLat = Number(body.endLat);
    const endLng = Number(body.endLng);

    if (isNaN(startLat) || isNaN(startLng) || isNaN(endLat) || isNaN(endLng)) {
      return res.status(400).json({
        success: false,
        error: "Invalid coordinates"
      });
    }

    const routeData = await getRouteDataWithFallback(startLat, startLng, endLat, endLng);

    return res.json({
      success: true,
      data: routeData
    });

  } catch (error) {
    console.error("Error in /getRoute:", error);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/* =======================================================
   📞 CALLS — SIGNALING + AGORA TOKENS
   Replaces the old POST /api/calls/token route.

   RTDB layout (written ONLY by this server):
     calls/{callId}        master record (no client access)
     user_calls/{uid}      each participant's current-call copy (client reads own)

   Endpoints (all require  Authorization: Bearer <Firebase ID token>):
     POST /api/calls/start    { orderId }
     POST /api/calls/accept   { callId }
     POST /api/calls/decline  { callId }
     POST /api/calls/end      { callId, reason? }   reason "no_answer" => status "missed"

   Caller and receiver are derived from the ORDER (userId / driverId),
   never from what the client claims.
======================================================= */
const CALL_RING_MS = 45000;
const CALL_STALE_ACTIVE_MS = 2 * 60 * 60 * 1000;
const CALL_ORDER_STATUSES = [
  "accepted",
  "driver_assigned",
  "arrived",
  "started",
  "at_store",
  "picked_up"
];
const RIDER_DRIVER_STORE_STATUSES = ["picked_up", "delivered"];
const RIDER_DRIVER_DIRECT_STATUSES = ["accepted", "arriving", "arrived", "started", "in_progress", "on_trip", "picked_up", "delivered"];

// ---- auth: returns verified uid, or sends 401 and returns null ----
async function requireCallUser(req, res) {
  try {
    const header = req.headers.authorization || "";
    const match = header.match(/^Bearer (.+)$/i);
    if (!match) {
      res.status(401).json({ success: false, error: "Missing auth token" });
      return null;
    }
    const decoded = await admin.auth().verifyIdToken(match[1]);
    return decoded.uid;
  } catch (e) {
    res.status(401).json({ success: false, error: "Invalid auth token" });
    return null;
  }
}

// ---- Agora token for a string uid (agora-token v2 API, durations in seconds) ----
function buildCallCredentials(channelName, uid) {
  const appId = process.env.AGORA_APP_ID;
  const appCertificate = process.env.AGORA_APP_CERTIFICATE;
  if (!appId || !appCertificate) {
    throw new Error("Agora credentials not configured on server");
  }
  const expireSeconds = 3600;
  const token = RtcTokenBuilder.buildTokenWithUserAccount(
    appId,
    appCertificate,
    channelName,
    uid,
    RtcRole.PUBLISHER,
    expireSeconds,
    expireSeconds
  );
  return {
    appId,
    token,
    channel: channelName,
    uid,
    tokenExpiresAt: Date.now() + expireSeconds * 1000
  };
}

// ---- HMAC for quick-decline action tokens ----
// FIX 2: if CALL_ACTION_SECRET is empty, return null (do not sign with an empty key).
function buildCallActionToken(callId, receiverId, expiresAt) {
  const secret = process.env.CALL_ACTION_SECRET || "";
  if (!secret) return null;
  return crypto
    .createHmac("sha256", secret)
    .update(`${callId}.${receiverId}.${expiresAt}`)
    .digest("hex");
}

// ---- per-user copy of a call record ----
function callCopyFor(call, uid) {
  return {
    ...call,
    direction: call.callerId === uid ? "outgoing" : "incoming",
    peerName: call.callerId === uid ? call.receiverName : call.callerName
  };
}

// ---- update master + both user copies (only copies that still point at this call) ----
async function applyCallUpdate(call, fields) {
  const updates = {};
  const next = { ...call, ...fields };
  for (const [k, v] of Object.entries(fields)) {
    updates[`calls/${call.callId}/${k}`] = v;
  }
  for (const pid of [call.callerId, call.receiverId]) {
    const snap = await rtdb.ref(`user_calls/${pid}/callId`).once("value");
    if (snap.val() === call.callId) {
      for (const [k, v] of Object.entries(fields)) {
        updates[`user_calls/${pid}/${k}`] = v;
      }
    }
  }
  await rtdb.ref().update(updates);
  return next;
}

// ---- remove a finished call's copies shortly after clients have seen the end ----
function scheduleCallCleanup(call) {
  setTimeout(async () => {
    try {
      for (const pid of [call.callerId, call.receiverId]) {
        const snap = await rtdb.ref(`user_calls/${pid}`).once("value");
        const copy = snap.val();
        if (copy && copy.callId === call.callId && !["ringing", "active"].includes(copy.status)) {
          await rtdb.ref(`user_calls/${pid}`).remove();
        }
      }
      await rtdb.ref(`calls/${call.callId}`).remove();
    } catch (e) {
      console.log("scheduleCallCleanup error", e?.message || e);
    }
  }, 15000);
}

async function finishCall(call, status, endReason) {
  // Talk time only exists if the call was actually answered (startedAt is set on accept).
  const answeredAt = Number(call.startedAt) || 0;
  const durationSeconds = answeredAt ? Math.max(0, Math.floor((Date.now() - answeredAt) / 1000)) : 0;
  const done = await applyCallUpdate(call, {
    status,
    endReason: endReason || null,
    endedAt: admin.database.ServerValue.TIMESTAMP,
    durationSeconds
  });

  // FIX 1: Notify each participant in their REAL collection (rider -> users, driver -> drivers, store -> stores).
  const callerCollection = PUSH_COLLECTION[call.callerRole] || "users";
  const receiverCollection = PUSH_COLLECTION[call.receiverRole] || "users";
  await pushData(callerCollection, call.callerId, { type: "call_ended", callId: String(call.callId), status: String(status) }, { ttlMs: 30000 });
  await pushData(receiverCollection, call.receiverId, { type: "call_ended", callId: String(call.callId), status: String(status) }, { ttlMs: 30000 });

  scheduleCallCleanup(done);
  return done;
}

async function loadCall(callId) {
  if (!callId) return null;
  const snap = await rtdb.ref(`calls/${callId}`).once("value");
  const call = snap.val();
  return call ? { ...call, callId } : null;
}

// Store <-> customer calls (Shop & Market stores only): before a driver is being searched for.
const STORE_CUSTOMER_STATUSES = ["accepted", "ready_for_pickup"];
const STORE_CUSTOMER_BLOCKED_DRIVER_STATUSES = ["assigned", "at_store", "picked_up", "delivered", "completed"];
// Store <-> driver calls: from driver_assigned until pickup.
const STORE_DRIVER_STATUSES = ["driver_assigned", "at_store"];
const STORE_DRIVER_DRIVER_STATUSES = ["assigned", "at_store"];
const STORE_ORDER_WORKFLOWS = ["store_delivery", "delivery"];
const STORE_REMIND_EVERY_MS = 60 * 1000;
const STORE_REMIND_MAX = 8;
const STORE_ALERT_MAX_AGE_MS = 15 * 60 * 1000;
const STORE_ACCEPT_GRACE_MS = Number(process.env.STORE_ACCEPT_GRACE_MS) || 5 * 60 * 1000;

// ---- small helpers ----
function toMillis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
}

function orderLabel(orderId, data) {
  return (data && data.orderId) || String(orderId).slice(-5).toUpperCase();
}

const PUSH_COLLECTION = { rider: "users", driver: "drivers", store: "stores" };

const CALLABLE_SHOP_CATEGORIES = ["market", "small_shop"];

async function isMarketStore(storeId) { const snap = await db.collection("stores").doc(storeId).get(); return snap.exists && CALLABLE_SHOP_CATEGORIES.includes(val((snap.data() || {}).category)); }

// ---- all FCM tokens a person has (store owners may be signed in on several devices) ----
async function getPushTokens(collection, id) {
  const doc = await db.collection(collection).doc(id).get();
  if (!doc.exists) return [];
  const d = doc.data() || {};
  const list = [];
  if (Array.isArray(d.fcmTokens)) list.push(...d.fcmTokens);
  [d.fcmToken, d.pushToken, d.profile && d.profile.fcmToken].forEach((t) => t && list.push(t));
  return [...new Set(list.filter((t) => typeof t === "string" && t.length > 20))];
}

// ---- data-only multicast push (no notification block) for native apps; prunes dead tokens ----
async function pushData(collection, id, data, { ttlMs }) {
  try {
    const tokens = await getPushTokens(collection, id);
    if (!tokens.length) return 0;
    // targetUid lets the phone drop a push that is not for the account signed in on it
    const stringData = Object.fromEntries(
      Object.entries({ ...(data || {}), targetUid: id }).map(([k, v]) => [k, String(v)])
    );
    const response = await admin.messaging().sendEachForMulticast({
      tokens,
      data: stringData,
      android: { priority: "high", ttl: ttlMs },
      webpush: { headers: { Urgency: "high", TTL: String(Math.floor(ttlMs / 1000)) } },
      apns: { headers: { "apns-priority": "10" } }
    });

    // Prune any tokens FCM reports as invalid
    const dead = [];
    (response.responses || []).forEach((r, i) => {
      if (r.success) return;
      const code = (r.error && r.error.code) || "";
      if (code.includes("registration-token-not-registered") || code.includes("invalid-registration-token")) {
        dead.push(tokens[i]);
      }
    });
    if (dead.length) {
      await db.collection(collection).doc(id).update({
        fcmTokens: admin.firestore.FieldValue.arrayRemove(...dead)
      }).catch(() => {});
    }
    return response.successCount || 0;
  } catch (e) {
    console.log("pushData error", e?.message || e);
    return 0;
  }
}

// ---- loud, high-priority push to a store owner (all devices); prunes dead tokens ----
async function pushToStore(storeId, { title, body, data = {}, ttlMs = 120000 }) {
  try {
    const tokens = await getPushTokens("stores", storeId);
    if (!tokens.length) return 0;
    const stringData = Object.fromEntries(Object.entries({ ...data, title, body, targetUid: storeId }).map(([k, v]) => [k, String(v)]));
    let sent = 0;
    for (const token of tokens) {
      try {
        await admin.messaging().send({
          token,
          notification: { title, body },
          data: stringData,
          android: {
            priority: "high",
            ttl: ttlMs,
            notification: { channelId: "new_orders", sound: "order", priority: "max" }
          },
          apns: {
            headers: { "apns-priority": "10" },
            payload: { aps: { sound: "order.caf", "interruption-level": "time-sensitive" } }
          },
          webpush: {
            headers: { Urgency: "high", TTL: String(Math.floor(ttlMs / 1000)) },
            ...(process.env.STORE_APP_URL ? { fcmOptions: { link: process.env.STORE_APP_URL } } : {})
          }
        });
        sent++;
      } catch (e) {
        const code = (e && e.code) || "";
        if (code.includes("registration-token-not-registered") || code.includes("invalid-registration-token")) {
          await db.collection("stores").doc(storeId).update({
            fcmTokens: admin.firestore.FieldValue.arrayRemove(token)
          }).catch(() => {});
        } else {
          console.log("pushToStore error", code || e?.message || e);
        }
      }
    }
    return sent;
  } catch (e) {
    console.log("pushToStore failed", e?.message || e);
    return 0;
  }
}

/* ---------------- NEW ORDER ALERT (exactly once per order) ---------------- */
async function notifyStoreNewOrder(orderId, data) {
  try {
    if (!data || !data.storeId) return;
    if (!STORE_ORDER_WORKFLOWS.includes(val(data.workflowType))) return;
    if (data.status !== "pending") return;
    if (data.storeNotifiedAt) return;
    const createdMs = toMillis(data.createdAt);
    if (createdMs && Date.now() - createdMs > STORE_ALERT_MAX_AGE_MS) return; // stale: never blast on restart

    const ref = db.collection("orders").doc(orderId);
    const won = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const d = snap.data() || {};
      if (d.storeNotifiedAt || d.status !== "pending") return false;
      t.update(ref, { storeNotifiedAt: Date.now(), storeRemindCount: 0 });
      return true;
    });
    if (!won) return;

    const body = `Order #${orderLabel(orderId, data)} from ${data.userName || "a customer"} is waiting. Tap to accept.`;
    await pushData("stores", data.storeId, {
      type: "new_order",
      orderId: String(orderId),
      title: "New order! 🛎️",
      body,
      expiresAt: String(Date.now() + 30000)
    }, { ttlMs: 60000 });
  } catch (e) {
    console.log("notifyStoreNewOrder error", e?.message || e);
  }
}

/* ---------------- ORDER CANCELLED BY THE CUSTOMER (once per order) ---------------- */
async function notifyStoreOrderCancelled(orderId, data) {
  try {
    if (!data || !data.storeId || !["cancelled", "cancelled_pending_refund"].includes(data.status)) return;
    if (!data.storeNotifiedAt || data.storeCancelNotifiedAt) return; // store never saw it, or already told
    const cancelledMs = toMillis(data.cancelledAt);
    if (cancelledMs && Date.now() - cancelledMs > STORE_ALERT_MAX_AGE_MS) return;

    const ref = db.collection("orders").doc(orderId);
    const won = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const d = snap.data() || {};
      if (d.storeCancelNotifiedAt || d.storeCancelNotified || !["cancelled", "cancelled_pending_refund"].includes(d.status)) return false;
      t.update(ref, { storeCancelNotifiedAt: Date.now(), storeCancelNotified: true });
      return true;
    });
    if (!won) return;

    const reason = val(data.cancellationReason).trim();
    await pushToStore(data.storeId, {
      title: "Order cancelled",
      body: `Order #${orderLabel(orderId, data)} was cancelled by the customer${reason ? ": " + reason : "."}`,
      data: { type: "order_cancelled", orderId: String(orderId) }
    });

    // Data-only signal for native apps to hide the accept panel
    await pushData("stores", data.storeId, {
      type: "order_ended",
      orderId: String(orderId)
    }, { ttlMs: 30000 });
  } catch (e) {
    console.log("notifyStoreOrderCancelled error", e?.message || e);
  }
}

/* ---------------- REMINDERS until the store responds ---------------- */
async function sweepStoreReminders() {
  try {
    const snap = await db.collection("orders").where("status", "==", "pending").get();
    const nowMs = Date.now();
    for (const doc of snap.docs) {
      const o = doc.data() || {};
      if (!o.storeId || !STORE_ORDER_WORKFLOWS.includes(val(o.workflowType))) continue;
      if (!o.storeNotifiedAt) continue;
      const createdMs = toMillis(o.createdAt);
      if (createdMs && nowMs - createdMs > STORE_ALERT_MAX_AGE_MS) continue;
      const count = Number(o.storeRemindCount) || 0;
      if (count >= STORE_REMIND_MAX) continue;
      const lastMs = Number(o.storeLastRemindAt) || Number(o.storeNotifiedAt) || 0;
      if (nowMs - lastMs < STORE_REMIND_EVERY_MS) continue;

      const won = await db.runTransaction(async (t) => {
        const fresh = await t.get(doc.ref);
        const d = fresh.data() || {};
        if (d.status !== "pending") return false;
        if ((Number(d.storeRemindCount) || 0) !== count) return false;
        t.update(doc.ref, { storeRemindCount: count + 1, storeLastRemindAt: nowMs });
        return true;
      });
      if (!won) continue;

      await pushToStore(o.storeId, {
        title: "Order still waiting ⏰",
        body: `Order #${orderLabel(doc.id, o)} has not been accepted yet. Customer is waiting.`,
        data: { type: "order_reminder", orderId: String(doc.id) }
      });
    }
  } catch (e) {
    console.log("sweepStoreReminders error", e?.message || e);
  }
}

/* ---------------- AUTO-REJECT unanswered store orders ---------------- */
async function sweepUnansweredStoreOrders() {
  try {
    const snap = await db.collection("orders").where("status", "==", "pending").get();
    const nowMs = Date.now();
    for (const doc of snap.docs) {
      const o = doc.data() || {};
      if (!o.storeId) continue;
      if (!STORE_ORDER_WORKFLOWS.includes(val(o.workflowType))) continue;
      const createdMs = toMillis(o.createdAt);
      if (!createdMs || nowMs - createdMs < STORE_ACCEPT_GRACE_MS) continue;

      const ref = doc.ref;
      let won = false;
      try {
        won = await db.runTransaction(async (t) => {
          const fresh = await t.get(ref);
          const d = fresh.data() || {};
          if (d.status !== "pending") return false;
          t.update(ref, {
            status: "rejected",
            rejectionReason: "still_closed",
            rejectedAt: admin.firestore.FieldValue.serverTimestamp(),
            autoRejected: true,
            rejectedBy: "system"
          });
          return true;
        });
      } catch (e) {
        console.log("sweepUnansweredStoreOrders transaction error", e?.message || e);
        continue;
      }
      if (!won) continue;

      try { await createNotification({ app: "store", uid: o.storeId, kind: "system", title: "Missed order", body: `Order #${orderLabel(doc.id, o)} was not accepted in time and was cancelled. The customer was told the store is unavailable.`, replyAllowed: false }); } catch (e) {}
      await pushToStore(o.storeId, {
        title: "Order expired",
        body: `Order #${orderLabel(doc.id, o)} was declined automatically because it was not accepted in time.`,
        data: { type: "order_expired", orderId: String(doc.id) }
      });

      // Data-only signal for native apps to hide the accept panel
      await pushData("stores", o.storeId, {
        type: "order_ended",
        orderId: String(doc.id)
      }, { ttlMs: 30000 });
    }
  } catch (e) {
    console.log("sweepUnansweredStoreOrders error", e?.message || e);
  }
}

/* ---------------- EXPIRY SWEEP for unanswered driver requests ---------------- */
// ===== FIX 5: grace reduced from 5000ms to 2000ms =====
async function sweepExpiredDriverRequests() {
  try {
    const snap = await rtdb.ref("driver_trip_requests").once("value");
    const all = snap.val() || {};
    const nowMs = Date.now();
    for (const driverUid of Object.keys(all)) {
      const byOrder = all[driverUid] || {};
      for (const orderId of Object.keys(byOrder)) {
        const node = byOrder[orderId] || {};
        if (node.status !== "incoming_request") continue;
        const exp = Number(node.expiresAt) || 0;
        if (!exp || (exp + 2000) >= nowMs) continue;

        await rtdb.ref(`driver_trip_requests/${driverUid}/${orderId}`).update({ status: "expired" }).catch(() => {});
        await rtdb.ref(`driver_trip_requests/${driverUid}/${orderId}`).remove().catch(() => {});
        await rtdb.ref(`drivers_online/${driverUid}`).update({ currentRequest: null }).catch(() => {});
        await recordDriverOutcome(driverUid, "expired");
        await pushData("drivers", driverUid, { type: "request_ended", orderId: String(orderId) }, { ttlMs: 30000 });
        await redispatchOrder(orderId, driverUid);
      }
    }
  } catch (e) {
    console.log("sweepExpiredDriverRequests error", e?.message || e);
  }
}

// ===== FIX 5 + FIX 6: split sweeps; expiry every 5s, stale presence every 60s =====
function startStoreReminderSweep() {
  setInterval(() => {
    sweepStoreReminders().catch((e) => console.log("sweepStoreReminders uncaught", e?.message || e));
    sweepUnansweredStoreOrders().catch((e) => console.log("sweepUnansweredStoreOrders uncaught", e?.message || e));
  }, 30 * 1000);

  // FIX 5: faster expiry on its own interval
  setInterval(() => {
    sweepExpiredDriverRequests().catch((e) => console.log("sweepExpiredDriverRequests uncaught", e?.message || e));
  }, 5000);

  // FIX 6: stale presence sweep
  setInterval(() => {
    sweepStaleDriverPresence().catch((e) => console.log("sweepStaleDriverPresence uncaught", e?.message || e));
  }, 60 * 1000);
}

/* ---------------- FIX 6: STALE PRESENCE SWEEP ---------------- */
const PRESENCE_STALE_MS = 10 * 60 * 1000; // 10 minutes
async function sweepStaleDriverPresence() {
  try {
    const [onlineSnap, locSnap] = await Promise.all([
      rtdb.ref("drivers_online").once("value"),
      rtdb.ref("driver_locations").once("value"),
    ]);
    const online = onlineSnap.val() || {};
    const locations = locSnap.val() || {};
    const nowMs = Date.now();
    for (const uid of Object.keys(online)) {
      const node = online[uid] || {};
      if (!node.isOnline) continue;
      if (node.isBusy) continue;
      const loc = locations[uid];
      const t = Number(loc && (loc.t || loc.updatedAt)) || 0;
      if (!t || nowMs - t > PRESENCE_STALE_MS) {
        await rtdb.ref(`drivers_online/${uid}`).update({ isOnline: false, updatedAt: nowMs }).catch(() => {});
      }
    }
  } catch (e) {
    console.log("sweepStaleDriverPresence error", e?.message || e);
  }
}

/* ---------------- DRIVER ACTIVITY OUTCOME HELPER ---------------- */
async function recordDriverOutcome(driverId, outcome) {
  try {
    if (!driverId || !outcome) return;
    // "cancelled_driver" = client cancelled with a driver-related reason (counts against the score)
    if (!["accepted", "declined", "expired", "cancelled_driver"].includes(outcome)) return;
    const ref = db.collection("drivers").doc(driverId);
    await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const d = snap.exists ? (snap.data() || {}) : {};
      const existing = Array.isArray(d.activityOutcomes) ? d.activityOutcomes : [];
      const next = existing.concat([outcome]).slice(-20);
      const acceptedCount = next.filter((x) => x === "accepted").length;
      const activityScore = next.length >= 5
        ? Math.round(100 * (acceptedCount / next.length))
        : null;
      t.set(ref, {
        activityOutcomes: next,
        activityScore,
        activityUpdatedAt: Date.now()
      }, { merge: true });
      return { activityScore, count: next.length };
    }).then((r) => {
      // tell the platform site when a driver keeps turning requests down
      if (r && r.activityScore !== null && r.count >= 10 && r.activityScore < 50) {
        createFlag({ app: "driver", uid: driverId, kind: "rejects_many_requests", severity: r.activityScore < 30 ? "high" : "warn",
          summary: `Activity score ${r.activityScore}% over the last ${r.count} requests` });
      }
    });
  } catch (e) {
    console.log("recordDriverOutcome error", e?.message || e);
  }
}


/* ---------------- ENSURE THE DRIVER -> PICKUP/STORE LINE EXISTS AFTER ACCEPT ---------------- */
// The matching step stores driverToPickupPolyline, but it can come back empty (route service hiccup).
// Without it the client shows no line from the driver to the store. Make sure one is saved.
async function ensurePickupPolyline(orderRef, orderData, driverId) {
  const firstNum = (...vals) => {
    for (const v of vals) { const n = Number(v); if (v !== null && v !== undefined && v !== "" && Number.isFinite(n)) return n; }
    return NaN;
  };
  try {
    const fresh = (await orderRef.get()).data() || {};
    if (fresh.driverToPickupPolyline) return;
    let lat = firstNum(orderData.pickupLat, orderData.pickupLocation && orderData.pickupLocation.latitude, orderData.pickupLocation && orderData.pickupLocation.lat);
    let lng = firstNum(orderData.pickupLng, orderData.pickupLocation && orderData.pickupLocation.longitude, orderData.pickupLocation && orderData.pickupLocation.lng);
    if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && orderData.storeId) {
      const st = await db.collection("stores").doc(String(orderData.storeId)).get();
      const loc = (st.exists && st.data().location) || {};
      lat = firstNum(loc.latitude, loc.lat);
      lng = firstNum(loc.longitude, loc.lng);
    }
    const locSnap = await rtdb.ref(`driver_locations/${driverId}`).once("value");
    const dl = locSnap.val() || {};
    const dLat = firstNum(Array.isArray(dl.l) ? dl.l[0] : undefined, dl.lat, dl.latitude);
    const dLng = firstNum(Array.isArray(dl.l) ? dl.l[1] : undefined, dl.lng, dl.longitude, dl.lon);
    if (![lat, lng, dLat, dLng].every(Number.isFinite)) return;
    const route = await getRouteDataWithFallback(dLat, dLng, lat, lng, []);
    if (!route || !route.encodedPolyline) return;
    await orderRef.update({
      driverToPickupPolyline: route.encodedPolyline,
      driverToPickupDistanceKm: route.distanceKm,
      driverToPickupEtaMinutes: route.durationMinutes,
    });
  } catch (e) { console.log("ensurePickupPolyline error", e && e.message); }
}

/* ---------------- REDISPATCH HELPER ---------------- */
async function redispatchOrder(orderId, driverId) {
  try {
    if (!orderId || !driverId) return;
    const orderRef = db.collection("orders").doc(orderId);
    const orderDoc = await orderRef.get();
    if (!orderDoc.exists) return;
    const orderData = orderDoc.data() || {};

    // Only continue if this driver still owns the pending offer
    if (orderData.driverId !== driverId) return;
    if (orderData.driverStatus !== "searching") return;

    const wf = val(orderData.workflowType);
    const st = val(orderData.status);
    const unanswered =
      (wf === "direct_trip" && st === "pending") ||
      ((wf === "store_delivery" || wf === "delivery") && st === "ready_for_pickup");
    if (!unanswered) return;

    const attempts = (Number(orderData.dispatchAttempts) || 0) + 1;
    await orderRef.update({
      driverId: null,
      excludedDriverIds: admin.firestore.FieldValue.arrayUnion(driverId),
      dispatchAttempts: attempts,
      driverStatus: attempts >= 5 ? "no_driver_found" : "waiting"
    });
  } catch (e) {
    console.log("redispatchOrder error", e?.message || e);
  }
}

/* ---------------- push to a call receiver (rider / driver / store) ---------------- */
async function pushIncomingCall(receiverId, receiverRole, callerName, callId, orderId, expiresAt) {
  try {
    const actionToken = buildCallActionToken(callId, receiverId, expiresAt); // may be null when CALL_ACTION_SECRET is empty
    const payload = {
      type: "incoming_call",
      callId: String(callId),
      orderId: String(orderId),
      callerName: String(callerName),
      title: "Incoming call",
      body: `${callerName} is calling you`,
      expiresAt: String(expiresAt)
      // FIX 2: only include actionToken if it was actually signed
    };
    if (actionToken) {
      payload.actionToken = actionToken;
    }
    const collection = PUSH_COLLECTION[receiverRole] || "users";
    await pushData(collection, receiverId, payload, { ttlMs: CALL_RING_MS });
  } catch (e) {
    console.log("pushIncomingCall error", e?.message || e);
  }
}

/* ---------------------- START (rider<->driver, store<->customer, store<->driver) ---------------------- */
app.post("/api/calls/start", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;

    const orderId = val(req.body && req.body.orderId);
    const target = val(req.body && req.body.target); // driver app sends "store" to call the store
    if (!orderId) {
      return res.status(400).json({ success: false, error: "Missing orderId" });
    }

    const orderDoc = await db.collection("orders").doc(orderId).get();
    if (!orderDoc.exists) {
      return res.status(404).json({ success: false, error: "Order not found" });
    }
    const od = orderDoc.data() || {};
    const riderId = od.riderId || od.userId || od.customerId || null;
    const driverId = od.driverId || null;
    const storeId = od.storeId || null;

    const callerIsRider = !!riderId && uid === riderId;
    const callerIsDriver = !!driverId && uid === driverId;
    const callerIsStore = !!storeId && uid === storeId;
    if (!callerIsRider && !callerIsDriver && !callerIsStore) {
      return res.status(403).json({ success: false, error: "Not part of this order" });
    }

    const status = val(od.status);
    const driverStatus = val(od.driverStatus);
    const isStoreOrder = !!storeId && STORE_ORDER_WORKFLOWS.includes(val(od.workflowType));
    const callableStore = !!storeId && (await isMarketStore(storeId));
    const riderDriverAllowed = storeId ? RIDER_DRIVER_STORE_STATUSES.includes(status) : RIDER_DRIVER_DIRECT_STATUSES.includes(status);
    const inCustomerWindow =
      isStoreOrder &&
      callableStore &&
      STORE_CUSTOMER_STATUSES.includes(status) &&
      !STORE_CUSTOMER_BLOCKED_DRIVER_STATUSES.includes(driverStatus);
    const inDriverWindow =
      isStoreOrder &&
      callableStore &&
      !!driverId &&
      STORE_DRIVER_STATUSES.includes(status) &&
      STORE_DRIVER_DRIVER_STATUSES.includes(driverStatus);
    const STORE_CALL_MESSAGE =
      "Calls are only available for Small Shops and Soweto Market orders, once the store has accepted the order and before a driver is assigned, or between the store and the assigned driver until the driver is at the store";

    let callerRole;
    let receiverRole;
    let receiverId;

    if (callerIsStore) {
      if (inCustomerWindow) {
        if (!riderId) return res.status(409).json({ success: false, error: "No customer on this order" });
        callerRole = "store"; receiverRole = "rider"; receiverId = riderId;
      } else if (inDriverWindow) {
        callerRole = "store"; receiverRole = "driver"; receiverId = driverId;
      } else {
        return res.status(409).json({ success: false, error: STORE_CALL_MESSAGE });
      }
    } else if (callerIsRider) {
      if (inCustomerWindow) {
        callerRole = "rider"; receiverRole = "store"; receiverId = storeId;
      } else {
        if (!driverId) return res.status(409).json({ success: false, error: "No driver assigned to this order yet" });
        if (!riderDriverAllowed) {
          const msg = storeId ? "You can call your driver once your order has been picked up" : "Calls are only available during an active trip";
          return res.status(409).json({ success: false, error: msg });
        }
        callerRole = "rider"; receiverRole = "driver"; receiverId = driverId;
      }
    } else {
      // caller is the driver
      if (target === "store") {
        if (!inDriverWindow) return res.status(409).json({ success: false, error: STORE_CALL_MESSAGE });
        callerRole = "driver"; receiverRole = "store"; receiverId = storeId;
      } else {
        if (!riderId) return res.status(409).json({ success: false, error: "No customer on this order" });
        if (!riderDriverAllowed) {
          const msg = storeId ? "You can call your driver once your order has been picked up" : "Calls are only available during an active trip";
          return res.status(409).json({ success: false, error: msg });
        }
        callerRole = "driver"; receiverRole = "rider"; receiverId = riderId;
      }
    }

    // busy / duplicate check on both participants
    for (const pid of [uid, receiverId]) {
      const snap = await rtdb.ref(`user_calls/${pid}`).once("value");
      const ex = snap.val();
      if (!ex) continue;

      const ringingLive = ex.status === "ringing" && Number(ex.expiresAt) > Date.now();
      const activeLive =
        ex.status === "active" &&
        (!ex.startedAt || Date.now() - Number(ex.startedAt) < CALL_STALE_ACTIVE_MS);

      if (ringingLive && ex.orderId === orderId && ex.callerId === uid) {
        const creds = buildCallCredentials(ex.channel, uid);
        return res.json({ success: true, callId: ex.callId, expiresAt: ex.expiresAt, ...creds });
      }
      if (ringingLive || activeLive) {
        return res.status(409).json({ success: false, error: "A call is already in progress" });
      }
    }

    const nameOf = {
      rider: od.userName || "Customer",
      driver: (od.driverSnapshot && od.driverSnapshot.firstName) || "Driver",
      store: od.storeName || "Store"
    };
    const callerName = nameOf[callerRole];
    const receiverName = nameOf[receiverRole];

    const callId = rtdb.ref("calls").push().key;
    const channel = `call_${callId}`;
    const call = {
      callId,
      orderId,
      channel,
      callerId: uid,
      receiverId,
      callerRole,
      receiverRole,
      callerName,
      receiverName,
      status: "ringing",
      createdAt: admin.database.ServerValue.TIMESTAMP,
      expiresAt: Date.now() + CALL_RING_MS,
      startedAt: null,
      endedAt: null,
      endReason: null
    };

    const creds = buildCallCredentials(channel, uid);

    await rtdb.ref().update({
      [`calls/${callId}`]: call,
      [`user_calls/${uid}`]: callCopyFor(call, uid),
      [`user_calls/${receiverId}`]: callCopyFor(call, receiverId)
    });

    pushIncomingCall(receiverId, receiverRole, callerName, callId, orderId, call.expiresAt);

    return res.json({ success: true, callId, expiresAt: call.expiresAt, ...creds });
  } catch (error) {
    console.error("Error in /api/calls/start:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

/* ---------------------- ACCEPT ---------------------- */
app.post("/api/calls/accept", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;

    const call = await loadCall(val(req.body && req.body.callId));
    if (!call) return res.status(404).json({ success: false, error: "Call not found" });
    if (call.receiverId !== uid) {
      return res.status(403).json({ success: false, error: "Not your call to answer" });
    }
    if (call.status !== "ringing" || Number(call.expiresAt) <= Date.now()) {
      return res.status(409).json({ success: false, error: "Call is no longer ringing" });
    }

    const creds = buildCallCredentials(call.channel, uid);
    await applyCallUpdate(call, {
      status: "active",
      startedAt: admin.database.ServerValue.TIMESTAMP
    });

    // FIX 1: Tell the receiver's other devices to stop ringing — in the receiver's real collection.
    const receiverCollection = PUSH_COLLECTION[call.receiverRole] || "users";
    await pushData(receiverCollection, call.receiverId, {
      type: "call_ended",
      callId: String(call.callId),
      status: "active"
    }, { ttlMs: 30000 });

    return res.json({ success: true, callId: call.callId, ...creds });
  } catch (error) {
    console.error("Error in /api/calls/accept:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

/* ---------------------- DECLINE ---------------------- */
app.post("/api/calls/decline", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;

    const call = await loadCall(val(req.body && req.body.callId));
    if (!call) return res.json({ success: true });
    if (call.receiverId !== uid) {
      return res.status(403).json({ success: false, error: "Not your call" });
    }
    if (call.status === "ringing") {
      await finishCall(call, "declined", "declined");
    }
    return res.json({ success: true });
  } catch (error) {
    console.error("Error in /api/calls/decline:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

/* ---------------------- DECLINE-QUICK (no Firebase auth) ---------------------- */
app.post("/api/calls/decline-quick", async (req, res) => {
  try {
    const body = req.body || {};
    const callId = val(body.callId);
    const actionToken = val(body.actionToken);
    if (!callId || !actionToken) {
      return res.status(403).json({ success: false, error: "Invalid action token" });
    }

    const call = await loadCall(callId);
    if (!call) {
      // Never 404: treat unknown call as already finished.
      return res.json({ success: true });
    }

    // FIX 2: if the secret is not configured, no valid action token can exist → 403.
    const expected = buildCallActionToken(call.callId, call.receiverId, call.expiresAt);
    if (!expected) {
      return res.status(403).json({ success: false, error: "Invalid action token" });
    }

    let ok = false;
    try {
      const a = Buffer.from(expected);
      const b = Buffer.from(actionToken);
      if (a.length === b.length) ok = crypto.timingSafeEqual(a, b);
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      return res.status(403).json({ success: false, error: "Invalid action token" });
    }

    if (call.status !== "ringing") {
      // Already finished — treat as success
      return res.json({ success: true });
    }

    await finishCall(call, "declined", "declined");
    return res.json({ success: true });
  } catch (error) {
    console.error("Error in /api/calls/decline-quick:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

/* ---------------------- END ---------------------- */
app.post("/api/calls/end", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;

    const call = await loadCall(val(req.body && req.body.callId));
    if (!call) return res.json({ success: true });
    if (call.callerId !== uid && call.receiverId !== uid) {
      return res.status(403).json({ success: false, error: "Not your call" });
    }
    if (call.status !== "ringing" && call.status !== "active") {
      return res.json({ success: true }); // already finished
    }

    const reason = val(req.body && req.body.reason);

    // A late "no_answer" from a client ring-timer must NEVER hang up a call that was answered.
    if (reason === "no_answer" && call.status === "active") {
      return res.json({ success: true, ignored: true });
    }
    // "no_answer" is only valid once the ring window has really expired, and only from the caller.
    if (reason === "no_answer" && call.status === "ringing") {
      if (uid !== call.callerId || Number(call.expiresAt) > Date.now() + 2000) {
        return res.json({ success: true, ignored: true });
      }
      await finishCall(call, "missed", "no_answer");
      return res.json({ success: true });
    }

    if (call.status === "ringing") {
      // Caller cancelled before the other side answered
      await finishCall(call, "ended", uid === call.callerId ? "cancelled" : "declined");
    } else {
      await finishCall(call, "ended", "hangup");
    }
    return res.json({ success: true });
  } catch (error) {
    console.error("Error in /api/calls/end:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

/* ---------- called when an order completes/cancels (rider, driver AND store) ---------- */
async function endCallsForOrder(orderId, orderData) {
  try {
    const ids = [
      orderData.riderId,
      orderData.userId,
      orderData.customerId,
      orderData.driverId,
      orderData.storeId
    ].filter(Boolean);
    for (const pid of [...new Set(ids)]) {
      const snap = await rtdb.ref(`user_calls/${pid}`).once("value");
      const copy = snap.val();
      if (copy && copy.orderId === orderId && (copy.status === "ringing" || copy.status === "active")) {
        const call = await loadCall(copy.callId);
        if (call) await finishCall(call, "ended", "trip_ended");
      }
    }
  } catch (e) {
    console.log("endCallsForOrder error", e?.message || e);
  }
}

/* =======================================================
   🔥 RTDB REQUEST STATUS SYNC
======================================================= */
async function updateDriverRequestStatus(
  driverId,
  orderId,
  status,
  extra = {}
) {

  try {

    if (
      !driverId ||
      !orderId
    ) {
      return;
    }

    await rtdb
      .ref(
        `driver_trip_requests/${driverId}/${orderId}`
      )
      .update({

        status,

        updatedAt:
          Date.now(),

        ...extra
      });

  } catch (error) {

    console.log(
      "updateDriverRequestStatus error",
      error
    );
  }
}

/* =======================================================
   🚚 MASTER TRUCK TABLE
======================================================= */
const TRUCK_MASTER = {

  h100: {
    tonnage: 1.5
  },

  canter: {
    tonnage: 2
  },

  dyna: {
    tonnage: 3
  },

  kia2700: {
    tonnage: 2.5
  },

  fuso: {
    tonnage: 5
  }
};

/* =======================================================
   🔥 DRIVER REQUEST CLEANUP ONLY
======================================================= */
async function removeDriverRequest(
  driverId,
  orderId
) {

  try {

    await rtdb
      .ref(
        `driver_trip_requests/${driverId}/${orderId}`
      )
      .remove();

  } catch (error) {

    console.log(
      "removeDriverRequest error",
      error
    );
  }
}

async function removeRequestFromAllDrivers(
  orderId
) {

  try {

    const requestSnap =
      await rtdb
        .ref(
          "driver_trip_requests"
        )
        .once("value");

    const requests =
      requestSnap.val() || {};

    for (
      const uid of Object.keys(
        requests
      )
    ) {

      await rtdb
        .ref(
          `driver_trip_requests/${uid}/${orderId}`
        )
        .remove();
    }

  } catch (error) {

    console.log(
      "removeRequestFromAllDrivers error",
      error
    );
  }
}

/* =======================================================
   🔥 TEST FIRESTORE ROUTE
======================================================= */
app.get(
  "/testfirestore",
  async (req, res) => {

    try {

      await db
        .collection("test")
        .doc("ping")
        .set({

          time:
            new Date()
              .toISOString()
        });

      return res.json({

        success: true
      });

    } catch (error) {

      return res
        .status(500)
        .json({

          error:
            error.message
        });
    }
  }
);

/* =======================================================
   🚗 SAVE DRIVER VEHICLE
======================================================= */
app.post(
  "/classifyVehicleAndSaveDriver",
  async (req, res) => {

    try {

      const body =
        req.body || {};

      const uid =
        val(body.uid);

      const type =
        val(body.type)
          .toLowerCase();

      if (
        !uid ||
        !type
      ) {

        return res
          .status(400)
          .json({

            error:
              "Missing uid or type"
          });
      }

      const brand =
        val(body.brand);

      const model =
        val(body.model);

      const productionYear =
        val(
          body.productionYear
        );

      const plateNumber =
        val(
          body.plateNumber
        );

      const color =
        val(body.color);

      let services =
        Array.isArray(
          body.services
        )
          ? body.services
          : [];

      const cargoType =
        val(
          body.cargoType
        ).toLowerCase();

      const refrigerationType =
        val(
          body.refrigerationType
        ).toLowerCase();

      const vehicleType =
        val(
          body.vehicleType ||
          body.model
        ).toLowerCase();

      const imageUrls =
        body.imageUrls || {};

      let vehicleCategories =
        [];

      let pricingCategories =
        [];

      let maxSeats = 0;

      let tonnage = null;

      if (
        type === "car"
      ) {

        const vehicleKey =
          `${brand}_${model}`
            .toLowerCase()
            .replace(
              /\s+/g,
              "_"
            );

        const rulesDoc =
          await db
            .collection(
              "vehicle_service_rules"
            )
            .doc(vehicleKey)
            .get();

        if (
          rulesDoc.exists
        ) {

          const rules =
            rulesDoc.data();

          const allowedRideCategories =
            rules.allowedRideCategories || [];

          const defaultRideCategory =
            rules.defaultRideCategory?.[0];

          vehicleCategories = [
            ...allowedRideCategories
          ];

          pricingCategories =
            allowedRideCategories.map(
              (cat) =>
                `ride_${cat}`
            );

          if (
            defaultRideCategory
          ) {

            const catDoc =
              await db
                .collection(
                  "ride_categories"
                )
                .doc(
                  defaultRideCategory
                )
                .get();

            if (
              catDoc.exists
            ) {

              maxSeats =
                catDoc.data()
                  .maxPassengers || 4;
            }
          }
        }

        if (

          services.includes(
            "courier"
          ) ||

          services.includes(
            "delivery"
          ) ||

          services.includes(
            "package"
          )

        ) {

          vehicleCategories.push(
            "delivery_car"
          );

          pricingCategories.push(
            "delivery_car"
          );
        }
      }

      if (
        type === "motorbike"
      ) {

        services = [

          "delivery",

          "courier",

          "package"
        ];

        vehicleCategories.push(
          "delivery_motorbike"
        );

        pricingCategories.push(
          "delivery_motorbike"
        );
      }

      if (
        type === "truck"
      ) {

        services = [

          "delivery",

          "delivery_truck"
        ];

        const master =
          TRUCK_MASTER[
            vehicleType
          ];

        if (
          !master
        ) {

          return res
            .status(400)
            .json({

              error:
                "Unknown truck type"
            });
        }

        tonnage =
          master.tonnage;

        vehicleCategories.push(
          "delivery_truck"
        );

        if (
          cargoType === "open"
        ) {

          vehicleCategories.push(
            "open_truck"
          );

          pricingCategories.push(
            "open_truck"
          );

          if (
            tonnage === 1.5
          ) {

            pricingCategories.push(
              "open_truck_1.5ton"
            );

          } else {

            pricingCategories.push(
              `open_truck_${tonnage}ton`
            );
          }

        } else {

          vehicleCategories.push(
            "closed_truck"
          );

          pricingCategories.push(
            "closed_truck"
          );

          if (

            refrigerationType ===
            "refrigerated"

          ) {

            pricingCategories.push(
              `refrigerated_truck_${tonnage}ton`
            );

          } else {

            pricingCategories.push(
              `enclosed_truck_${tonnage}ton`
            );
          }
        }

        if (

          refrigerationType ===
          "refrigerated"

        ) {

          pricingCategories.push(
            `refrigerated_truck_${tonnage}ton`
          );

        } else if (
          cargoType === "open"
        ) {

          pricingCategories.push(
            `open_truck_${tonnage}ton`
          );

        } else {

          pricingCategories.push(
            `enclosed_truck_${tonnage}ton`
          );
        }
      }

      if (
        type === "minibus"
      ) {

        services = [
          "ride"
        ];

        vehicleCategories.push(
          "xxl"
        );

        pricingCategories.push(
          "ride_xxl"
        );

        maxSeats = 10;
      }

      if (
        type === "bicycle"
      ) {

        services = [

          "delivery",

          "courier",

          "package"
        ];

        vehicleCategories.push(
          "delivery_bicycle"
        );

        pricingCategories.push(
          "delivery_bicycle"
        );
      }

      vehicleCategories = [
        ...new Set(vehicleCategories)
      ];

      pricingCategories = [
        ...new Set(pricingCategories)
      ];

      const vehicle = {

        type,

        brand,

        model,

        productionYear,

        plateNumber,

        color,

        services,

        cargoType,

        refrigerationType,

        tonnage,

        vehicleCategory:
          vehicleCategories,

        pricingCategory:
          pricingCategories,

        maxSeats,

        carImage:
          val(
            imageUrls.carImage
          ),

        vehicleLicense:
          val(
            imageUrls.vehicleLicense
          ),

        registrationCertificate:
          val(
            imageUrls.registrationCertificate
          )
      };

      await db
        .collection("drivers")
        .doc(uid)
        .set(

          {

            uid,

            updatedAt:
              now(),

            registrationStep: 6,

            vehicle
          },

          {
            merge: true
          }
        );

      await rtdb
        .ref(
          `drivers/${uid}/vehicle`
        )
        .set(vehicle);

      return res.json({

        success: true,

        vehicleCategories,

        pricingCategories
      });

    } catch (error) {

      return res
        .status(500)
        .json({

          error:
            error.message
        });
    }
  }
);

/* =======================================================
   📍 DRIVER LOCATION UPDATE
======================================================= */
app.post(
  "/updateDriverLocation",
  async (req, res) => {

    try {

      const body =
        req.body || {};

      const driverId =
        val(body.driverId);

      const lat =
        Number(body.lat);

      const lng =
        Number(body.lng);

      if (
        !driverId
      ) {

        return res
          .status(400)
          .json({

            error:
              "Missing driverId"
          });
      }

      // Validate coordinates are finite numbers
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(200).json({ success: true, ignored: true });
      }

      const nowTs = Date.now();

      // Reject any fix that would imply > 45 m/s vs the stored one
      try {
        const prevSnap = await rtdb.ref(`driver_locations/${driverId}`).once("value");
        const prev = prevSnap.val();
        if (prev && Array.isArray(prev.l) && prev.l.length === 2) {
          const prevLat = Number(prev.l[0]);
          const prevLng = Number(prev.l[1]);
          const prevT = Number(prev.t) || Number(prev.updatedAt) || 0;
          if (Number.isFinite(prevLat) && Number.isFinite(prevLng) && prevT > 0) {
            const distKm = haversine(prevLat, prevLng, lat, lng);
            const dtSec = Math.max(0.001, (nowTs - prevT) / 1000);
            const speed = (distKm * 1000) / dtSec;
            if (speed > 45) {
              return res.status(200).json({ success: true, ignored: true });
            }
          }
        }
      } catch (e) {
        console.log("updateDriverLocation prev check error", e?.message || e);
      }

      await rtdb
        .ref(
          `driver_locations/${driverId}`
        )
        .set({

          l: [lat, lng],

          lat,

          lng,

          t: nowTs,

          updatedAt:
            nowTs
        });

      await db
        .collection("drivers")
        .doc(driverId)
        .set({

          currentLocation: {

            lat,

            lng,

            updatedAt:
              now()
          }

        }, {
          merge: true
        });

      return res.json({

        success: true
      });

    } catch (error) {

      return res
        .status(500)
        .json({

          error:
            error.message
        });
    }
  }
);

/* =======================================================
   🔥 DRIVER ONLINE STATUS
======================================================= */
app.post(
  "/setDriverOnlineStatus",
  async (req, res) => {

    try {

      const body =
        req.body || {};

      const driverId =
        val(body.driverId);

      const isOnline =
        !!body.isOnline;

      if (
        !driverId
      ) {

        return res
          .status(400)
          .json({

            error:
              "Missing driverId"
          });
      }

      await rtdb
        .ref(
          `drivers_online/${driverId}`
        )
        .update({

          isOnline,

          updatedAt:
            Date.now()
        });

      await db
        .collection("drivers")
        .doc(driverId)
        .set({

          isOnline,

          updatedAt:
            now()

        }, {
          merge: true
        });

      return res.json({

        success: true
      });

    } catch (error) {

      return res
        .status(500)
        .json({

          error:
            error.message
        });
    }
  }
);

/* =======================================================
   📍 HAVERSINE
======================================================= */
function haversine(
  lat1,
  lon1,
  lat2,
  lon2
) {

  const R = 6371;

  const dLat =
    (
      lat2 - lat1
    ) *
    Math.PI / 180;

  const dLon =
    (
      lon2 - lon1
    ) *
    Math.PI / 180;

  const a =

    Math.sin(
      dLat / 2
    ) ** 2 +

    Math.cos(
      lat1 * Math.PI / 180
    ) *

    Math.cos(
      lat2 * Math.PI / 180
    ) *

    Math.sin(
      dLon / 2
    ) ** 2;

  return R * (

    2 *

    Math.atan2(
      Math.sqrt(a),
      Math.sqrt(1 - a)
    )
  );
}

/* =======================================================
   💰 CALCULATE FARE
======================================================= */
function calculateFare(
  baseFare,
  km
) {

  return Math.round(
    baseFare + (km * 6)
  );
}

const DRIVER_SEARCH_RADIUS_KM = 7;
const DELIVERY_FAMILY = ["courier", "package", "delivery"];
// ===== FIX 3: location freshness from env (default 90000ms) =====
const LOCATION_MAX_AGE_MS = Number(process.env.LOCATION_MAX_AGE_MS) || 90000;
const ETA_THROTTLE_MS = 15 * 1000;     // at most one ORS call every 15s per order
const ETA_MIN_MOVE_M = 30;             // only recompute when driver moved > 30m
const ETA_MAX_SPEED_MS = 45;           // reject jumps that imply > 45 m/s

function locationIsFresh(loc) {
  if (!loc) return false;
  const t = Number(loc.t) || Number(loc.updatedAt) || 0;
  if (!t) return false;
  return (Date.now() - t) <= LOCATION_MAX_AGE_MS;
}

const VEHICLE_CAPACITY_KG = { delivery_bicycle: 8, delivery_motorbike: 25, delivery_car: 200, open_truck: 5000, closed_truck: 5000, delivery_truck: 5000 };

function vehicleCapacityKg(vehicle) { const type = val(vehicle && vehicle.type).toLowerCase(); if (type === "bicycle") return 8; if (type === "motorbike") return 25; if (type === "car") return 200; if (type === "truck") return (Number(vehicle.tonnage) || 5) * 1000; return 200; }

/* =======================================================
   FIX 1 + FIX 2: SINGLE ELIGIBILITY FUNCTION + DIAGNOSTICS
   Used by BOTH findMatchingDriver and /getRideOptions so
   they behave identically. Also requires verificationStatus
   === "approved" (FIX 1 addition).
======================================================= */
const _elIgReasonOrder = [
  "not_online",
  "busy",
  "no_location",
  "stale_location",
  "no_vehicle",
  "not_approved",
  "service_mismatch",
  "category_mismatch",
  "capacity",
  "out_of_radius",
  "excluded",
];

/**
 * Single source of truth for whether a driver may be dispatched.
 * @param {string} uid - driver uid
 * @param {Object} driverDoc - drivers/{uid} data
 * @param {Object} online - drivers_online snapshot (whole object)
 * @param {Object} locations - driver_locations snapshot (whole object)
 * @param {Object} ctx - { dispatchService, pickupLat, pickupLng, totalKg, excludedDriverIds, requiredCategory }
 * @returns {{ok: boolean, reason: string|null, distanceKm: number|null, locAgeSec: number|null}}
 */
function evaluateDriver(uid, driverDoc, online, locations, ctx) {
  const d = driverDoc || {};
  const ctxObj = ctx || {};
  const onlineNode = (online || {})[uid] || {};
  const loc = (locations || {})[uid];

  const locT = Number(loc && (loc.t || loc.updatedAt)) || 0;
  const locAgeSec = locT ? Math.round((Date.now() - locT) / 1000) : null;

  const distanceKm = loc && Array.isArray(loc.l) && loc.l.length === 2
    ? haversine(
        Number(ctxObj.pickupLat),
        Number(ctxObj.pickupLng),
        Number(loc.l[0]),
        Number(loc.l[1])
      )
    : null;

  const reasons = [];
  const out = (reason) => ({ ok: false, reason, distanceKm, locAgeSec });

  if (Array.isArray(ctxObj.excludedDriverIds) && ctxObj.excludedDriverIds.includes(uid)) {
    reasons.push("excluded");
  }
  if (!onlineNode.isOnline) {
    reasons.push("not_online");
  }
  if (onlineNode.isBusy) {
    reasons.push("busy");
  }
  if (!loc || !Array.isArray(loc.l) || loc.l.length !== 2) {
    reasons.push("no_location");
  } else if (!locationIsFresh(loc)) {
    reasons.push("stale_location");
  }
  if (!d.vehicle) {
    reasons.push("no_vehicle");
  }
  if (d.verificationStatus !== "approved" && !(d.vehicle && d.vehicle.verificationStatus === "approved")) {
    reasons.push("not_approved");
  }

  const dispatchService = val(ctxObj.dispatchService);
  const requiredCategory = val(ctxObj.requiredCategory);

  if (d.vehicle) {
    const pricing = d.vehicle.pricingCategory || [];
    const categories = d.vehicle.vehicleCategory || [];
    const services = d.vehicle.services || [];

    if (dispatchService) {
      const serviceOk = dispatchService === "delivery_any"
        ? [...pricing, ...categories].some((c) => String(c).startsWith("delivery_"))
        : (pricing.includes(dispatchService) ||
        categories.includes(dispatchService));
      if (!serviceOk) {
        reasons.push("service_mismatch");
      }
    }

    if (requiredCategory) {
      const catOk =
        pricing.includes(requiredCategory) ||
        categories.includes(requiredCategory);
      if (!catOk) {
        reasons.push("category_mismatch");
      }
    }

    const totalKg = Number(ctxObj.totalKg) || 0;
    if (totalKg > 0 && vehicleCapacityKg(d.vehicle) < totalKg) {
      reasons.push("capacity");
    }
  }

  if (distanceKm != null && distanceKm > DRIVER_SEARCH_RADIUS_KM) {
    reasons.push("out_of_radius");
  }

  if (reasons.length === 0) {
    return { ok: true, reason: null, distanceKm, locAgeSec };
  }

  // Deterministic priority — pick the first in the ordered list.
  const reason = _elIgReasonOrder.find((r) => reasons.includes(r)) || reasons[0];
  return { ok: false, reason, distanceKm, locAgeSec };
}

/* FIX 2: diagnostics helper */
function logZeroDriverDiagnostics(source, reasonCounts, rejected) {
  // 3 closest rejected drivers
  const closest = [...rejected]
    .sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity))
    .slice(0, 3)
    .map((r) => ({
      uid: String(r.uid || "").slice(-4),
      reason: r.reason,
      distanceKm: r.distanceKm == null ? null : Math.round(r.distanceKm * 100) / 100,
      locAgeSec: r.locAgeSec,
    }));
  console.log(JSON.stringify({
    source,
    zeroDrivers: true,
    reasonCounts,
    closestRejected: closest,
  }));
}

/* =======================================================
   🔥 FIND MATCHING DRIVER (FIX 3: PARALLEL ORS)
   FIX 1: now delegates to evaluateDriver.
======================================================= */
async function findMatchingDriver(
  orderData
) {

  try {

    const pickupLat =
      Number(
        orderData.pickupLat
      );

    const pickupLng =
      Number(
        orderData.pickupLng
      );

    const dispatchService =
      val(
        orderData.dispatchService
      );

    if (
      !dispatchService
    ) {

      return null;
    }

    const onlineSnap =
      await rtdb
        .ref(
          "drivers_online"
        )
        .once("value");

    const locationSnap =
      await rtdb
        .ref(
          "driver_locations"
        )
        .once("value");

    const online =
      onlineSnap.val() || {};

    const locations =
      locationSnap.val() || {};

    const driversSnap =
      await db
        .collection(
          "drivers"
        )
        .get();

    let matches = [];
    const reasonCounts = {};
    const rejected = [];

    driversSnap.forEach(
      (doc) => {
        const d =
          doc.data() || {};

        const uid =
          d.uid || doc.id;

        if (!uid) return;

        const evalRes = evaluateDriver(uid, d, online, locations, {
          dispatchService,
          pickupLat,
          pickupLng,
          totalKg: Number(orderData.totalKg) || 0,
          excludedDriverIds: orderData.excludedDriverIds,
        });

        if (!evalRes.ok) {
          reasonCounts[evalRes.reason] = (reasonCounts[evalRes.reason] || 0) + 1;
          rejected.push({ uid, reason: evalRes.reason, distanceKm: evalRes.distanceKm, locAgeSec: evalRes.locAgeSec });
          return;
        }

        const lat = Number(locations[uid].l[0]);
        const lng = Number(locations[uid].l[1]);

        matches.push({ uid, distance: evalRes.distanceKm, driverLat: lat, driverLng: lng });
      }
    );

    if (matches.length === 0) {
      logZeroDriverDiagnostics("findMatchingDriver", reasonCounts, rejected);
      return null;
    }

    // Sort by haversine distance and take top 5 for ORS refinement
    matches.sort(
      (a, b) =>
        a.distance -
        b.distance
    );
    
    const topCandidates = matches.slice(0, 5);
    
    // Parallel ORS calls for refined driver→pickup routes
    const refinedMatches = await Promise.all(
      topCandidates.map(async (candidate) => {
        try {
          const routeData = await getRouteData(
            candidate.driverLat, candidate.driverLng,
            pickupLat, pickupLng
          );
          if (routeData) {
            return {
              uid: candidate.uid,
              distance: routeData.distanceKm,
              driverToPickupDistanceKm: routeData.distanceKm,
              driverToPickupEtaMinutes: routeData.durationMinutes,
              driverToPickupEncodedPolyline: routeData.encodedPolyline
            };
          }
        } catch (e) {
          console.log(`ORS failed for candidate ${candidate.uid}:`, e.message);
        }
        // Fallback to haversine
        return {
          uid: candidate.uid,
          distance: candidate.distance,
          driverToPickupDistanceKm: candidate.distance,
          driverToPickupEtaMinutes: Math.max(2, Math.round(candidate.distance * 2)),
          driverToPickupEncodedPolyline: null
        };
      })
    );

    refinedMatches.sort((a, b) => a.driverToPickupDistanceKm - b.driverToPickupDistanceKm);
    const bestMatch = refinedMatches[0] || null;
    
    if (bestMatch) {
      return {
        uid: bestMatch.uid,
        distance: bestMatch.driverToPickupDistanceKm,
        driverToPickupDistanceKm: bestMatch.driverToPickupDistanceKm,
        driverToPickupEtaMinutes: bestMatch.driverToPickupEtaMinutes,
        driverToPickupEncodedPolyline: bestMatch.driverToPickupEncodedPolyline
      };
    }
    
    return null;

  } catch (error) {

    console.log(
      "findMatchingDriver error",
      error
    );

    return null;
  }
}

/* =======================================================
   🔥 SEND REQUEST TO DRIVER (MODIFIED WITH ROUTING DATA + STOPS)
======================================================= */
async function sendRequestToDriver(
  orderId,
  orderData,
  driverUid,
  routingData = {}
) {

  try {

    const workflowType =
      val(
        orderData.workflowType
      );

    const payload = {

      orderId,

      workflowType,

      requestType:
        workflowType,

      status:
        "incoming_request",

      createdAt:
        admin
          .database
          .ServerValue
          .TIMESTAMP,

      expiresAt:
        Date.now() + 30000,

      // Flat routing fields for driver app — NO raw geometry arrays
      pickupLat: Number(orderData.pickupLat),
      pickupLng: Number(orderData.pickupLng),
      dropLat: Number(orderData.dropLat),
      dropLng: Number(orderData.dropLng),
      pickupAddress: val(orderData.pickupAddress),
      destinationAddress: val(orderData.destinationAddress),

      tripDistanceKm: routingData.tripDistanceKm || null,
      tripEtaMinutes: routingData.tripDurationMinutes || null,

      encodedPolyline: routingData.tripEncodedPolyline || null,

      driverToPickupDistanceKm: routingData.driverToPickupDistanceKm || null,
      driverToPickupEtaMinutes: routingData.driverToPickupEtaMinutes || null,
      driverToPickupEncodedPolyline: routingData.driverToPickupEncodedPolyline || null,

      stops: orderData.stops || [],   // ADDED: top-level stops for driver app

      vehicleCategory: val(orderData.vehicleCategory),
      dispatchService: val(orderData.dispatchService),
      fare: orderData.fare || null,
      total: orderData.total ?? null, fee: orderData.fee ?? null,

      data: orderData
    };

    await rtdb
      .ref(
        `driver_trip_requests/${driverUid}/${orderId}`
      )
      .set(payload);

    await rtdb
      .ref(
        `drivers_online/${driverUid}`
      )
      .update({

        currentRequest:
          orderId
      });

    console.log(
      `Request sent to driver ${driverUid} with routing data`
    );

  } catch (error) {

    console.log(
      "sendRequestToDriver error",
      error
    );
  }
}
 
/* =======================================================
   🔥 DISPATCH ORDER (FIX 2: stops & Firestore field names)
   + NEW: push notification to matched driver
   FIX 4: removed the initial driverStatus->searching update
   (now claimed atomically in the Firestore listener).
======================================================= */
async function dispatchOrder(orderId, orderData) {
  try {
    const workflowType = val(orderData.workflowType);

    // Store orders: if the pickup (store) coordinates are missing/zero, take them from the store
    // document so the routes (driver -> store and store -> customer) can be drawn.
    if (orderData.storeId && (!Number.isFinite(Number(orderData.pickupLat)) || Number(orderData.pickupLat) === 0 || !Number(orderData.pickupLng))) {
      try {
        const st = await db.collection("stores").doc(String(orderData.storeId)).get();
        const loc = (st.exists && st.data().location) || null;
        const sLat = Number(loc && (loc.lat ?? loc.latitude));
        const sLng = Number(loc && (loc.lng ?? loc.longitude));
        if (Number.isFinite(sLat) && Number.isFinite(sLng) && (sLat !== 0 || sLng !== 0)) {
          orderData = { ...orderData, pickupLat: sLat, pickupLng: sLng, storeLat: sLat, storeLng: sLng };
          await db.collection("orders").doc(orderId).update({ pickupLat: sLat, pickupLng: sLng, storeLat: sLat, storeLng: sLng }).catch(() => {});
        }
      } catch (e) {
        console.log("store coordinate lookup failed", e?.message || e);
      }
    }

    // Extract stops with coordinates (filter out zero-coord stops)
    const stops = (orderData.stops || []).filter(
      s => s && Number(s.lat) !== 0 && Number(s.lng) !== 0
    );

    // Step 1: Get trip route (pickup → stops → destination) via ORS
    const tripRouteData = await getRouteDataWithFallback(
      Number(orderData.pickupLat),
      Number(orderData.pickupLng),
      Number(orderData.dropLat),
      Number(orderData.dropLng),
      stops
    );

    // Step 2: Find best matching driver (parallel ORS calls inside)
    const matchedDriver = await findMatchingDriver(orderData);

    if (!matchedDriver) {
      await db.collection("orders").doc(orderId).update({ driverStatus: "no_driver_found" });
      return;
    }

    const routingData = {
      tripDistanceKm: tripRouteData.distanceKm,
      tripDurationMinutes: tripRouteData.durationMinutes,
      tripEncodedPolyline: tripRouteData.encodedPolyline,
      driverToPickupDistanceKm: matchedDriver.driverToPickupDistanceKm || null,
      driverToPickupEtaMinutes: matchedDriver.driverToPickupEtaMinutes || null,
      driverToPickupEncodedPolyline: matchedDriver.driverToPickupEncodedPolyline || null
    };

    // Step 4: Save to Firestore — use field names the client app reads
    await db.collection("orders").doc(orderId).update({
      driverId: matchedDriver.uid,
      distanceKm: tripRouteData.distanceKm,
      durationMinutes: tripRouteData.durationMinutes,
      polyline: tripRouteData.encodedPolyline,                          // client reads: orderData.polyline
      encodedPolyline: tripRouteData.encodedPolyline,
      driverToPickupDistanceKm: matchedDriver.driverToPickupDistanceKm || null,
      driverToPickupEtaMinutes: matchedDriver.driverToPickupEtaMinutes || null,
      driverToPickupPolyline: matchedDriver.driverToPickupEncodedPolyline || null  // client reads: orderData.driverToPickupPolyline
    });

    // Step 5: Send request to driver (RTDB — existing behavior)
    await sendRequestToDriver(
      orderId,
      { ...orderData, driverStatus: "searching" },
      matchedDriver.uid,
      routingData
    );

    // Step 6: Data-only push to the matched driver's native app
    await pushData("drivers", matchedDriver.uid, {
      type: "new_trip_request",
      orderId: String(orderId),
      workflowType: String(workflowType || ""),
      title: "New ride request",
      body: "Tap to view the trip details and accept.",
      expiresAt: String(Date.now() + 30000)
    }, { ttlMs: 30000 });

  } catch (error) {
    console.log("dispatchOrder error", error);
  }
}

/* =======================================================
   🔥 LIVE ETA LISTENERS (NEW FEATURE)
======================================================= */
const activeListeners = new Map(); // orderId → { off: Function }
const etaState = new Map(); // orderId → { lastMs, lastLat, lastLng }

function startPickupEtaListener(orderId, driverId, pickupLat, pickupLng, orderRef) {
  const key = `pickup_${orderId}`;
  if (activeListeners.has(key)) return;

  const locRef = rtdb.ref(`driver_locations/${driverId}`);
  const handler = locRef.on('value', async (snap) => {
    const loc = snap.val();
    if (!loc?.l) return;

    const lat = Number(loc.l[0]);
    const lng = Number(loc.l[1]);
    const locT = Number(loc.t) || Number(loc.updatedAt) || 0;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

    const state = etaState.get(key) || { lastMs: 0, lastLat: null, lastLng: null };

    // Reject jumps implying > 45 m/s from the previous sample
    if (state.lastLat != null && state.lastLng != null && state.lastMs) {
      const distKm = haversine(state.lastLat, state.lastLng, lat, lng);
      const dtSec = Math.max(0.001, (Date.now() - state.lastMs) / 1000);
      if ((distKm * 1000) / dtSec > ETA_MAX_SPEED_MS) return;
    }

    // Throttle: at most once per 15s per order
    const nowMs = Date.now();
    if (state.lastMs && (nowMs - state.lastMs) < ETA_THROTTLE_MS) {
      return;
    }

    // Require > 30m movement since last computation
    if (state.lastLat != null && state.lastLng != null) {
      const movedM = haversine(state.lastLat, state.lastLng, lat, lng) * 1000;
      if (movedM < ETA_MIN_MOVE_M) return;
    }

    const routeData = await getRouteData(lat, lng, pickupLat, pickupLng);
    if (routeData) {
      await orderRef.update({
        driverToPickupEtaMinutes: routeData.durationMinutes,
        driverToPickupDistanceKm: routeData.distanceKm,
      }).catch(() => {});
      etaState.set(key, { lastMs: nowMs, lastLat: lat, lastLng: lng });
    } else {
      // Mark attempt time even on failure so we don't hammer ORS
      etaState.set(key, { lastMs: nowMs, lastLat: lat, lastLng: lng });
    }
  });

  activeListeners.set(key, () => {
    locRef.off('value', handler);
    etaState.delete(key);
  });
}

function stopPickupEtaListener(orderId) {
  const key = `pickup_${orderId}`;
  const off = activeListeners.get(key);
  if (off) {
    off();
    activeListeners.delete(key);
  }
}

function startTripEtaListener(orderId, driverId, dropLat, dropLng, orderRef) {
  const key = `trip_${orderId}`;
  if (activeListeners.has(key)) return;

  const locRef = rtdb.ref(`driver_locations/${driverId}`);
  const handler = locRef.on('value', async (snap) => {
    const loc = snap.val();
    if (!loc?.l) return;

    const lat = Number(loc.l[0]);
    const lng = Number(loc.l[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

    const state = etaState.get(key) || { lastMs: 0, lastLat: null, lastLng: null };

    if (state.lastLat != null && state.lastLng != null && state.lastMs) {
      const distKm = haversine(state.lastLat, state.lastLng, lat, lng);
      const dtSec = Math.max(0.001, (Date.now() - state.lastMs) / 1000);
      if ((distKm * 1000) / dtSec > ETA_MAX_SPEED_MS) return;
    }

    const nowMs = Date.now();
    if (state.lastMs && (nowMs - state.lastMs) < ETA_THROTTLE_MS) {
      return;
    }

    if (state.lastLat != null && state.lastLng != null) {
      const movedM = haversine(state.lastLat, state.lastLng, lat, lng) * 1000;
      if (movedM < ETA_MIN_MOVE_M) return;
    }

    const routeData = await getRouteData(lat, lng, dropLat, dropLng);
    if (routeData) {
      await orderRef.update({
        durationMinutes: routeData.durationMinutes,
        distanceKm: routeData.distanceKm,
      }).catch(() => {});
      etaState.set(key, { lastMs: nowMs, lastLat: lat, lastLng: lng });
    } else {
      etaState.set(key, { lastMs: nowMs, lastLat: lat, lastLng: lng });
    }
  });

  activeListeners.set(key, () => {
    locRef.off('value', handler);
    etaState.delete(key);
  });
}

function stopTripEtaListener(orderId) {
  const key = `trip_${orderId}`;
  const off = activeListeners.get(key);
  if (off) {
    off();
    activeListeners.delete(key);
  }
}

/* =======================================================
   FIX 7: LUSAKA DAILY EARNINGS DATE KEY
======================================================= */
function lusakaDateKey() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lusaka" }).format(new Date());
}

/* =======================================================
   🔥 CENTRALIZED UPDATE TRIP STATUS
   FRONTEND SYNCED VERSION (WITH LIVE ETA LISTENERS)
   + NEW: push notifications to rider
======================================================= */
app.post(
  "/updateTripStatus",
  async (req, res) => {

    try {

      const body =
        req.body || {};

      const orderId =
        val(body.orderId);

      const driverId =
        val(body.driverId);

      const status =
        val(body.status);

      if (
        !orderId ||
        !driverId ||
        !status
      ) {

        return res
          .status(400)
          .json({

            error:
              "Missing orderId, driverId or status"
          });
      }

      const allowedStatuses = [

        "accepted",

        "declined",

        "arrived",

        "started",

        "completed",

        "at_store",

        "picked_up",

        "delivered",

        "cancelled"
      ];

      if (
        !allowedStatuses.includes(
          status
        )
      ) {

        return res
          .status(400)
          .json({

            error:
              "Invalid status"
          });
      }

      const orderRef =
        db
          .collection("orders")
          .doc(orderId);

      const orderDoc =
        await orderRef.get();

      if (
        !orderDoc.exists
      ) {

        return res
          .status(404)
          .json({

            error:
              "Order not found"
          });
      }

      const orderData =
        orderDoc.data() || {};

      const workflowType =
        val(
          orderData.workflowType
        );

      // Extract coordinates for live ETA listeners
      const pickupLat = Number(orderData.pickupLat);
      const pickupLng = Number(orderData.pickupLng);
      const dropLat = Number(orderData.dropLat);
      const dropLng = Number(orderData.dropLng);

      // NEW: helper to fire rider push notifications (fire-and-forget)
      const notifyRider = async (title, bodyText, extra = {}) => {
        try {
          const riderId =
            orderData.riderId ||
            orderData.userId ||
            orderData.customerId ||
            null;

          if (!riderId) return;

          const userDoc = await db.collection("users").doc(riderId).get();
          if (!userDoc.exists) return;

          const uData = userDoc.data() || {};
          const riderToken =
            uData.fcmToken ||
            uData.pushToken ||
            uData?.profile?.fcmToken ||
            null;

          if (!riderToken) return;

          await sendPushNotification(
            riderToken,
            title,
            bodyText,
            {
              type: "trip_status",
              status: String(status || ""),
              orderId: String(orderId || ""),
              ...extra
            }
          );
        } catch (e) {
          console.log("notifyRider error", e?.message || e);
        }
      };

      // Wording differs for store deliveries (orders) and rides (trips)
      const isStoreDelivery = !!orderData.storeId || (typeof workflowType !== "undefined" && STORE_ORDER_WORKFLOWS.includes(workflowType));
      // Data-only push: the phone rings it like a call even when the app is closed, on the home screen or in another app.
      const ringRider = async (kind, title, bodyText) => {
        try {
          const riderId = orderData.riderId || orderData.userId || orderData.customerId || null;
          if (!riderId) return;
          const sent = await pushData("users", riderId, { type: "rider_alert", tone: kind, title, body: bodyText, orderId: String(orderId || "") }, { ttlMs: 120000 });
          if (!sent) await notifyRider(title, bodyText);
        } catch (e) { console.log("ringRider error", e?.message || e); }
      };

      // NEW: helper to record earnings once per order (guarded by earningsRecorded)
      // FIX 7: also writes drivers/{driverId}/earnings/{dateKey} atomically.
      const recordEarningsOnce = async (earningsAmount) => {
        try {
          if (!earningsAmount || earningsAmount <= 0) return;
          const driverRef = db.collection("drivers").doc(driverId);
          const dateKey = lusakaDateKey();
          const dailyRef = driverRef.collection("earnings").doc(dateKey);
          const currency = orderData.currency || "ZMW";
          await db.runTransaction(async (t) => {
            const orderSnap = await t.get(orderRef);
            const od = orderSnap.data() || {};
            if (od.earningsRecorded) return;
            const driverSnap = await t.get(driverRef);
            const dd = driverSnap.exists ? (driverSnap.data() || {}) : {};
            const stats = dd.stats || {};
            const prevTrips = Number(stats.totalTrips) || 0;
            const prevEarnings = Number(stats.totalEarnings) || 0;
            t.update(orderRef, {
              earningsRecorded: true,
              driverEarnings: earningsAmount
            });
            t.set(driverRef, {
              stats: {
                totalTrips: prevTrips + 1,
                totalEarnings: prevEarnings + earningsAmount
              }
            }, { merge: true });
            // FIX 7: daily earnings doc
            t.set(dailyRef, {
              total: admin.firestore.FieldValue.increment(earningsAmount),
              trips: admin.firestore.FieldValue.increment(1),
              currency,
              date: dateKey,
              updatedAt: now()
            }, { merge: true });
          });
        } catch (e) {
          console.log("recordEarningsOnce error", e?.message || e);
        }
      };

      /* =======================================================
         🔥 DECLINED
      ======================================================= */
      if (
        status === "declined"
      ) {

        await removeDriverRequest(
          driverId,
          orderId
        );

        await rtdb
          .ref(
            `drivers_online/${driverId}`
          )
          .update({

            currentRequest:
              null
          });

        // Data-only signal for native driver apps to hide the accept panel
        await pushData("drivers", driverId, {
          type: "request_ended",
          orderId: String(orderId)
        }, { ttlMs: 30000 });

        // Record outcome and attempt a re-dispatch (never fail the response because of them)
        try {
          await recordDriverOutcome(driverId, "declined");
          await redispatchOrder(orderId, driverId);
        } catch (e) {
          console.log("declined follow-up error", e?.message || e);
        }

        return res.json({

          success: true
        });
      }

      /* =======================================================
         🔥 ACCEPTED
      ======================================================= */
      if (
        status === "accepted"
      ) {

        // Only accept a request that is really addressed to this driver
        const acceptOk =
          orderData.driverId === driverId &&
          orderData.driverStatus === "searching" &&
          (
            workflowType === "direct_trip"
              ? orderData.status === "pending"
              : orderData.status === "ready_for_pickup"
          );

        if (!acceptOk) {
          await removeDriverRequest(driverId, orderId);
          return res.status(409).json({ error: "This request is no longer available" });
        }

        /* ---------------------------------------------------
           📦 FETCH DRIVER SNAPSHOT FROM DRIVERS COLLECTION
        --------------------------------------------------- */
        let driverSnapshot = {};

        try {

          const driverDoc =
            await db
              .collection("drivers")
              .doc(driverId)
              .get();

          if (
            driverDoc.exists
          ) {

            const driverData =
              driverDoc.data() || {};

            const profile =
              driverData.profile || {};

            const vehicle =
              driverData.vehicle || {};

            driverSnapshot = {

              firstName:
                val(
                  profile.firstName
                ),

              profilePicture:
                val(
                  profile.profilePicture
                ),

              rating:
                driverData.rating ?? 0,

              brand:
                val(
                  vehicle.brand
                ),

              carImage:
                val(
                  vehicle.carImage
                ),

              color:
                val(
                  vehicle.color
                ),

              model:
                val(
                  vehicle.model
                ),

              plateNumber:
                val(
                  vehicle.plateNumber
                ),

              vehicleType:
                val(
                  vehicle.type
                ),

              cargoType:
                val(
                  vehicle.cargoType
                ),

              refrigerationType:
                val(
                  vehicle.refrigerationType
                ),

              vehicleIcon:
                resolveVehicleIconName(
                  vehicle
                )
            };
          }

        } catch (snapshotError) {

          console.log(
            "driverSnapshot fetch error",
            snapshotError
          );
        }

        /* ---------------------------------------------------
           🚗 DIRECT TRIP — accept immediately
        --------------------------------------------------- */
        if (

          workflowType ===
          "direct_trip"

        ) {

          await orderRef.update({

            driverId,

            status:
              "accepted",

            driverStatus:
              "assigned",

            acceptedAt:
              now(),

            updatedAt:
              now(),

            driverSnapshot
          });
        }

        /* ---------------------------------------------------
           🚚 STORE DELIVERY / DELIVERY — second accept
           (driverStatus must already be "searching")
        --------------------------------------------------- */
        if (

          workflowType ===
            "store_delivery" ||

          workflowType ===
            "delivery"

        ) {

          await orderRef.update({

            driverId,

            status:
              "driver_assigned",

            driverStatus:
              "assigned",

            acceptedAt:
              now(),

            updatedAt:
              now(),

            driverSnapshot
          });
        }

        await ensurePickupPolyline(orderRef, orderData, driverId);

        await updateDriverRequestStatus(

          driverId,

          orderId,

          "accepted"
        );

        await rtdb
          .ref(
            `drivers_online/${driverId}`
          )
          .update({

            isBusy: true,

            currentTrip:
              orderId,

            currentRequest:
              null
          });

        const requestSnap =
          await rtdb
            .ref(
              "driver_trip_requests"
            )
            .once("value");

        const requests =
          requestSnap.val() || {};

        for (
          const uid of Object.keys(
            requests
          )
        ) {

          if (
            uid !== driverId
          ) {

            await rtdb
              .ref(
                `driver_trip_requests/${uid}/${orderId}`
              )
              .remove();
          }
        }

        // Data-only signal for this driver's native app
        await pushData("drivers", driverId, {
          type: "request_ended",
          orderId: String(orderId)
        }, { ttlMs: 30000 });

        // Data-only signal for the store's native app
        if (orderData.storeId) {
          await pushData("stores", orderData.storeId, {
            type: "order_ended",
            orderId: String(orderId)
          }, { ttlMs: 30000 });
        }

        // Start pickup ETA listener (for both direct and store delivery)
        startPickupEtaListener(orderId, driverId, pickupLat, pickupLng, orderRef);

        // NEW: notify rider that a driver accepted
        ringRider("accepted", "Driver is on the way", isStoreDelivery
          ? "Your driver has accepted your order and is heading to the store to pick it up."
          : "Your driver has accepted your trip and is heading to pickup.");

        if (orderData.storeId && STORE_ORDER_WORKFLOWS.includes(workflowType)) {
          pushToStore(orderData.storeId, {
            title: "Driver assigned 🚗",
            body: `${(driverSnapshot && driverSnapshot.firstName) || "A driver"} is coming to pick up order #${orderLabel(orderId, orderData)}.`,
            data: { type: "driver_assigned", orderId: String(orderId) }
          });
        }

        // Record outcome — fire and forget, never fail the response
        try {
          await recordDriverOutcome(driverId, "accepted");
        } catch (e) {
          console.log("accepted recordDriverOutcome error", e?.message || e);
        }

        return res.json({

          success: true
        });
      }

      /* =======================================================
         🔥 DRIVER VALIDATION
      ======================================================= */
      if (
        orderData.driverId !==
        driverId
      ) {

        return res
          .status(403)
          .json({

            error:
              "Driver mismatch"
          });
      }

      /* =======================================================
         🔥 ARRIVED
      ======================================================= */
      if (
        status === "arrived"
      ) {

        await orderRef.update({

          status:
            "arrived",

          driverStatus:
            "arrived",

          updatedAt:
            now()
        });

        await updateDriverRequestStatus(

          driverId,

          orderId,

          "arrived"
        );

        // Stop pickup listener (driver has arrived at pickup)
        stopPickupEtaListener(orderId);

        // NEW: notify rider
        ringRider("arrived", isStoreDelivery ? "Your driver is at the store" : "Your driver has arrived", isStoreDelivery
          ? "Your driver has arrived at the store to collect your order."
          : "Your driver is waiting at the pickup location.");

        return res.json({

          success: true
        });
      }

      /* =======================================================
         🔥 STARTED
      ======================================================= */
      if (
        status === "started"
      ) {

        await orderRef.update({

          status:
            "started",

          driverStatus:
            "started",

          updatedAt:
            now()
        });

        await updateDriverRequestStatus(

          driverId,

          orderId,

          "started"
        );

        // Stop pickup listener if still running
        stopPickupEtaListener(orderId);

        // RECOMPUTE trip route from driver's current location through stops → drop.
        // Ensures the started leg includes any stops added after acceptance.
        try {
          const locSnap = await rtdb.ref(`driver_locations/${driverId}`).once("value");
          const loc = locSnap.val();
          let startLat = null;
          let startLng = null;
          if (loc && Array.isArray(loc.l) && loc.l.length === 2) {
            const clat = Number(loc.l[0]);
            const clng = Number(loc.l[1]);
            if (Number.isFinite(clat) && Number.isFinite(clng)) {
              startLat = clat;
              startLng = clng;
            }
          }

          const validStops = (orderData.stops || []).filter(
            s => s && Number(s.lat) !== 0 && Number(s.lng) !== 0
          );

          if (startLat !== null && startLng !== null) {
            const startedRoute = await getRouteDataWithFallback(
              startLat,
              startLng,
              dropLat,
              dropLng,
              validStops
            );
            if (startedRoute && startedRoute.encodedPolyline) {
              await orderRef.update({
                polyline: startedRoute.encodedPolyline,
                encodedPolyline: startedRoute.encodedPolyline,
                distanceKm: startedRoute.distanceKm,
                durationMinutes: startedRoute.durationMinutes,
              });
              await rtdb.ref(`driver_trip_requests/${driverId}/${orderId}`).update({
                encodedPolyline: startedRoute.encodedPolyline,
                stops: validStops,
                tripDistanceKm: startedRoute.distanceKm,
                tripEtaMinutes: startedRoute.durationMinutes,
              }).catch(() => {});
            }
          }
        } catch (e) {
          console.log("started route recompute error", e?.message || e);
        }

        // Start trip ETA listener (driver → destination)
        startTripEtaListener(orderId, driverId, dropLat, dropLng, orderRef);

        return res.json({

          success: true
        });
      }

      /* =======================================================
         🔥 AT STORE
      ======================================================= */
      if (
        status === "at_store"
      ) {

        await orderRef.update({

          status:
            "at_store",

          driverStatus:
            "at_store",

          updatedAt:
            now()
        });

        await updateDriverRequestStatus(

          driverId,

          orderId,

          "at_store"
        );

        // Stop pickup listener (driver reached store)
        stopPickupEtaListener(orderId);

        if (orderData.storeId) {
          pushToStore(orderData.storeId, {
            title: "Driver has arrived 📦",
            body: `The driver is at your store for order #${orderLabel(orderId, orderData)}.`,
            data: { type: "driver_at_store", orderId: String(orderId) }
          });
        }

        return res.json({

          success: true
        });
      }

      /* =======================================================
         🔥 PICKED UP
      ======================================================= */
      if (
        status === "picked_up"
      ) {

        await orderRef.update({

          status:
            "picked_up",

          driverStatus:
            "picked_up",

          updatedAt:
            now()
        });

        await updateDriverRequestStatus(

          driverId,

          orderId,

          "picked_up"
        );

        // Stop pickup listener
        stopPickupEtaListener(orderId);
        // Start trip ETA listener (store delivery: driver → dropoff)
        startTripEtaListener(orderId, driverId, dropLat, dropLng, orderRef);

        return res.json({

          success: true
        });
      }

      /* =======================================================
         🔥 DELIVERED
      ======================================================= */
      if (
        status === "delivered"
      ) {

        const driverEarnings =
          workflowType === "direct_trip"
            ? Number(orderData.total ?? orderData.fare ?? 0)
            : Number(orderData.fee ?? orderData.driverEarnings ?? 0);

        await orderRef.update({

          status:
            "delivered",

          driverStatus:
            "delivered",

          updatedAt:
            now(),

          completedAt:
            orderData.completedAt || now(),

          driverEarnings
        });

        await updateDriverRequestStatus(

          driverId,

          orderId,

          "delivered"
        );

        // Stop both listeners
        stopPickupEtaListener(orderId);
        stopTripEtaListener(orderId);

        // Record earnings once (guarded by earningsRecorded)
        await recordEarningsOnce(driverEarnings);

        return res.json({

          success: true
        });
      }

      /* =======================================================
         🔥 COMPLETED
      ======================================================= */
      if (
        status === "completed"
      ) {

        // Idempotent: a double tap must not reset an earned order back to pending
        if (orderData.status === "completed") {
          return res.json({ success: true, alreadyApplied: true });
        }

        const driverEarnings =
          workflowType === "direct_trip"
            ? Number(orderData.total ?? orderData.fare ?? 0)
            : Number(orderData.fee ?? orderData.driverEarnings ?? 0);

        await orderRef.update({

          status:
            "completed",

          driverStatus:
            "completed",

          completedAt:
            orderData.completedAt || now(),

          updatedAt:
            now(),

          driverEarnings,

          driverEarningsStatus: "pending",

          driverEarningsAmount:
            STORE_ORDER_WORKFLOWS.includes(val(orderData.workflowType))
              ? (Number(orderData.fee) || 0)
              : (Number(orderData.total ?? orderData.fare) || 0),

          driverEarningsCurrency: orderData.currency || "ZMW"
        });

        await updateDriverRequestStatus(

          driverId,

          orderId,

          "completed"
        );

        await removeRequestFromAllDrivers(
          orderId
        );

        await rtdb
          .ref(
            `drivers_online/${driverId}`
          )
          .update({

            isBusy: false,

            currentTrip: null,

            currentRequest: null
          });

        // Stop both listeners
        stopPickupEtaListener(orderId);
        stopTripEtaListener(orderId);

        // Record earnings once (guarded by earningsRecorded)
        await recordEarningsOnce(driverEarnings);

        // NEW: notify rider
        ringRider("delivered", isStoreDelivery ? "Order delivered" : "Trip completed", isStoreDelivery
          ? "Thanks for ordering with us. Please rate your experience."
          : "Thanks for riding with us. Please rate your experience.");

        return res.json({

          success: true
        });
      }

      /* =======================================================
         🔥 CANCELLED
      ======================================================= */
      if (
        status === "cancelled"
      ) {

        await orderRef.update({

          status:
            "cancelled",

          driverStatus:
            "cancelled",

          cancelledAt:
            now(),

          updatedAt:
            now()
        });

        await updateDriverRequestStatus(

          driverId,

          orderId,

          "cancelled"
        );

        await removeRequestFromAllDrivers(
          orderId
        );

        await rtdb
          .ref(
            `drivers_online/${driverId}`
          )
          .update({

            isBusy: false,

            currentTrip: null,

            currentRequest: null
          });

        // Data-only signal for driver's native app
        await pushData("drivers", driverId, {
          type: "request_ended",
          orderId: String(orderId)
        }, { ttlMs: 30000 });

        // Data-only signal for the store's native app
        if (orderData.storeId) {
          await pushData("stores", orderData.storeId, {
            type: "order_ended",
            orderId: String(orderId)
          }, { ttlMs: 30000 });
        }

        // Stop both listeners
        stopPickupEtaListener(orderId);
        stopTripEtaListener(orderId);

        return res.json({

          success: true
        });
      }

      return res
        .status(400)
        .json({

          error:
            "Unhandled status"
        });

    } catch (error) {

      console.log(
        "updateTripStatus error",
        error
      );

      return res
        .status(500)
        .json({

          error:
            error.message
        });
    }
  }
);

/* =======================================================
   🔥 NEW ROUTE: POST /ackDriverEarnings
   Body: { orderId }
   Requires Firebase ID token.
======================================================= */
app.post("/ackDriverEarnings", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;

    const orderId = val(req.body && req.body.orderId);
    if (!orderId) {
      return res.status(400).json({ success: false, error: "Missing orderId" });
    }

    const orderRef = db.collection("orders").doc(orderId);
    const orderDoc = await orderRef.get();

    if (!orderDoc.exists) {
      return res.status(404).json({ success: false, error: "Order not found" });
    }

    const orderData = orderDoc.data() || {};

    if (orderData.driverId !== uid) {
      return res.status(403).json({ success: false, error: "Not your order" });
    }

    if (orderData.status !== "completed") {
      return res.status(409).json({ success: false, error: "Trip is not completed" });
    }

    if (orderData.driverEarningsStatus === "earned") {
      return res.json({ success: true, alreadyApplied: true });
    }

    if (orderData.driverEarningsStatus === undefined || orderData.driverEarningsStatus === null) {
      // Old order — do not write anything
      return res.json({ success: true, skipped: true });
    }

    await orderRef.update({
      driverEarningsStatus: "earned",
      driverEarningsAckAt: now()
    });

    return res.json({ success: true });

  } catch (error) {
    console.error("Error in /ackDriverEarnings:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

/* =======================================================
   FIX 2: DEBUG ROUTE
   GET /debug/driver-eligibility?driverId=&serviceType=&dispatchService=&pickupLat=&pickupLng=
   Protected by x-debug-key header === env DEBUG_KEY
======================================================= */
app.get("/debug/driver-eligibility", async (req, res) => {
  try {
    const expected = process.env.DEBUG_KEY || "";
    const provided = String(req.headers["x-debug-key"] || "");
    if (!expected || provided !== expected) {
      return res.status(403).json({ success: false, error: "Forbidden" });
    }

    const driverId = val(req.query.driverId);
    const serviceType = val(req.query.serviceType) || val(req.query.dispatchService);
    const dispatchService = val(req.query.dispatchService) || serviceType;
    const pickupLat = Number(req.query.pickupLat);
    const pickupLng = Number(req.query.pickupLng);

    if (!driverId) {
      return res.status(400).json({ success: false, error: "Missing driverId" });
    }

    const [driverDoc, onlineSnap, locSnap] = await Promise.all([
      db.collection("drivers").doc(driverId).get(),
      rtdb.ref("drivers_online").once("value"),
      rtdb.ref("driver_locations").once("value"),
    ]);

    if (!driverDoc.exists) {
      return res.status(404).json({ success: false, error: "Driver not found" });
    }

    const online = onlineSnap.val() || {};
    const locations = locSnap.val() || {};

    const evalRes = evaluateDriver(driverId, driverDoc.data() || {}, online, locations, {
      dispatchService,
      pickupLat,
      pickupLng,
    });

    return res.json({ success: true, data: evalRes });
  } catch (error) {
    console.error("Error in /debug/driver-eligibility:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

/* ---------------- CHAT MESSAGE PUSH (client <-> driver) ----------------
   Apps write to messages/{orderId}/thread/{id}. When the app is in the background the
   phone gets a banner at the top (data-only push; the native kit shows it). */
(function startChatPushListener() {
  // Off by default: this listener reads every chat message once at start-up (Firestore reads cost
  // money and a restart re-reads them). Set CHAT_PUSH=1 on Render to turn chat banners on.
  if (process.env.CHAT_PUSH !== "1") return;
  const startedAt = Date.now();
  let first = true;
  try {
    db.collectionGroup("thread").onSnapshot(
      async (snapshot) => {
        if (first) { first = false; return; } // ignore the initial dump of old messages
        for (const change of snapshot.docChanges()) {
          if (change.type !== "added") continue;
          try {
            const m = change.doc.data() || {};
            const ref = change.doc.ref;
            const orderId = ref.parent && ref.parent.parent ? ref.parent.parent.id : "";
            if (!orderId || !m.text) continue;
            const ts = toMillis(m.timestamp) || Date.now();
            if (ts < startedAt - 5000 || Date.now() - ts > 2 * 60 * 1000) continue; // old / stale
            const orderSnap = await db.collection("orders").doc(orderId).get();
            if (!orderSnap.exists) continue;
            const o = orderSnap.data() || {};
            const fromDriver = m.sender === "driver";
            const targetId = fromDriver ? (o.userId || o.riderId || o.clientId) : o.driverId;
            const collection = fromDriver ? "users" : "drivers";
            if (!targetId) continue;
            await pushData(collection, String(targetId), {
              type: "chat_message",
              orderId: String(orderId),
              title: String(m.senderName || (fromDriver ? "Driver" : "Customer")),
              body: String(m.text).slice(0, 140)
            }, { ttlMs: 60000 });
          } catch (e) {
            console.log("chat push error", e?.message || e);
          }
        }
      },
      (e) => console.log("chat push listener error", e?.message || e)
    );
  } catch (e) {
    console.log("chat push listener failed", e?.message || e);
  }
})();

/* =======================================================
   🔥 FIRESTORE ORDERS LISTENER
   FIX 4: atomic driverStatus "waiting" -> "searching" claim
   before dispatchOrder; dispatchOrder no longer writes it.
======================================================= */
db.collection("orders")
  .onSnapshot(
    async (snapshot) => {

      for (
        const change of
        snapshot.docChanges()
      ) {

        const doc =
          change.doc;

        const data =
          doc.data() || {};

        const orderId =
          doc.id;

        const workflowType =
          val(
            data.workflowType
          );

        const status =
          val(
            data.status
          );

        const driverStatus =
          val(
            data.driverStatus
          );

        if (change.type === "added" || change.type === "modified") {
          notifyStoreNewOrder(orderId, data);
          notifyStoreOrderCancelled(orderId, data);
        }

        if (

          (
            change.type ===
            "added" ||

            change.type ===
            "modified"
          ) &&

          (
            workflowType ===
              "store_delivery" ||

            workflowType ===
              "delivery"
          ) &&

          status ===
            "ready_for_pickup" &&

          driverStatus ===
            "waiting"

        ) {
          // FIX 4: atomic claim
          const won = await claimDispatch(orderId);
          if (!won) continue;
          console.log(
            "Starting store delivery dispatch"
          );

          await dispatchOrder(
            orderId,
            data
          );
        }

        if (

          (
            change.type ===
            "added" ||

            change.type ===
            "modified"
          ) &&

          workflowType ===
            "direct_trip" &&

          status ===
            "pending" &&

          driverStatus ===
            "waiting"

        ) {
          // FIX 4: atomic claim
          const won = await claimDispatch(orderId);
          if (!won) continue;
          console.log(
            "Starting direct trip dispatch"
          );

          await dispatchOrder(
            orderId,
            data
          );
        }

        if (

          status ===
            "completed" ||

          status ===
            "cancelled"

        ) {

          if (
            data.driverId
          ) {

            await rtdb
              .ref(
                `drivers_online/${data.driverId}`
              )
              .update({

                isBusy: false,

                currentTrip:
                  null,

                currentRequest:
                  null
              });
          }

          await removeRequestFromAllDrivers(
            orderId
          );

          // NEW: end any active call associated with this order
          await endCallsForOrder(orderId, data);
        }
      }
    }
  );

/* =======================================================
   FIX 4: atomic dispatch claim helper
   Moves driverStatus "waiting" -> "searching" and sets
   dispatchStartedAt inside a transaction. Returns true iff
   this caller won the claim.
======================================================= */
async function claimDispatch(orderId) {
  try {
    const orderRef = db.collection("orders").doc(orderId);
    return await db.runTransaction(async (t) => {
      const snap = await t.get(orderRef);
      if (!snap.exists) return false;
      const d = snap.data() || {};
      if (d.driverStatus !== "waiting") return false;
      t.update(orderRef, {
        driverStatus: "searching",
        dispatchStartedAt: now()
      });
      return true;
    });
  } catch (e) {
    console.log("claimDispatch error", e?.message || e);
    return false;
  }
}

/* =======================================================
   🚕 GET RIDE OPTIONS (FIX 4: stops, parallel pricing, polyline)
   FIX 1: uses evaluateDriver; now also requires verificationStatus === "approved".
   FIX 2: logs diagnostics when zero usable drivers.
======================================================= */
app.post("/getRideOptions", async (req, res) => { try { const body = req.body || {}; const pickupLat = Number(body.pickupLat); const pickupLng = Number(body.pickupLng); const dropLat = Number(body.dropLat); const dropLng = Number(body.dropLng); const serviceType = (body.serviceType || "ride").toLowerCase(); const totalKg = Math.max(0, Number(body.totalKg) || 0); const isDeliveryFamily = DELIVERY_FAMILY.includes(serviceType);

const stops = (Array.isArray(body.stops) ? body.stops : []).filter(
  s => s && Number(s.lat) !== 0 && Number(s.lng) !== 0
);

const tripRoute = await getRouteDataWithFallback(pickupLat, pickupLng, dropLat, dropLng, stops);
const tripKm = tripRoute.distanceKm;
const tripDurationMinutes = tripRoute.durationMinutes;
const tripEncodedPolyline = tripRoute.encodedPolyline;

let categories = [];
if (serviceType === "ride") {
  categories = ["economy", "comfort", "premium", "women", "aletwende", "xl", "xxl"];
}
if (serviceType === "courier" || serviceType === "package") {
  categories = ["delivery_bicycle", "delivery_motorbike", "delivery_car"];
  if (totalKg > VEHICLE_CAPACITY_KG.delivery_car) categories.push("open_truck", "closed_truck");
}
if (serviceType === "delivery") {
  categories = ["delivery_bicycle", "delivery_motorbike", "delivery_car", "open_truck", "closed_truck"];
}
if (serviceType === "delivery_truck") {
  categories = ["delivery_truck"];
}

const onlineSnap = await rtdb.ref("drivers_online").once("value");
const locationSnap = await rtdb.ref("driver_locations").once("value");
const online = onlineSnap.val() || {};
const locations = locationSnap.val() || {};
const driversSnap = await db.collection("drivers").get();

const drivers = [];
let onlineFree = 0;
const reasonCounts = {};
const rejected = [];

driversSnap.forEach((doc) => {
  const d = doc.data() || {};
  const uid = d.uid || doc.id;
  if (!uid) return;

  // FIX 1: route through evaluateDriver with dispatchService=serviceType.
  const evalRes = evaluateDriver(uid, d, online, locations, {
    dispatchService: "",   // ride/courier "service" is NOT a category; services[] is checked below
    pickupLat,
    pickupLng,
    totalKg,
  });

  if (evalRes.ok && !isDeliveryFamily) {
    const svc = Array.isArray(d.vehicle && d.vehicle.services) ? d.vehicle.services : [];
    if (!svc.includes(serviceType)) {
      reasonCounts.service_mismatch = (reasonCounts.service_mismatch || 0) + 1;
      rejected.push({ uid, reason: "service_mismatch", distanceKm: evalRes.distanceKm, locAgeSec: evalRes.locAgeSec });
      return;
    }
  }

  if (!evalRes.ok) {
    reasonCounts[evalRes.reason] = (reasonCounts[evalRes.reason] || 0) + 1;
    rejected.push({ uid, reason: evalRes.reason, distanceKm: evalRes.distanceKm, locAgeSec: evalRes.locAgeSec });
    return;
  }

  onlineFree++;

  const lat = Number(locations[uid].l[0]);
  const lng = Number(locations[uid].l[1]);
  const distance = evalRes.distanceKm != null ? evalRes.distanceKm : haversine(pickupLat, pickupLng, lat, lng);

  const services = Array.isArray(d.vehicle.services) ? d.vehicle.services : [];
  const vehicleCategory = Array.isArray(d.vehicle.vehicleCategory) ? d.vehicle.vehicleCategory : [];
  const pricingCategory = Array.isArray(d.vehicle.pricingCategory) ? d.vehicle.pricingCategory : [];

  drivers.push({
    uid,
    distance,
    capacityKg: vehicleCapacityKg(d.vehicle),
    vehicle: { ...d.vehicle, services, vehicleCategory, pricingCategory }
  });
});

drivers.sort((a, b) => a.distance - b.distance);

const categoryMatches = categories.map(category => {
  const capacityKg = isDeliveryFamily ? (VEHICLE_CAPACITY_KG[category] || null) : null;
  const tooHeavy = !!capacityKg && totalKg > capacityKg;
  if (tooHeavy) return { category, capacityKg, tooHeavy, match: null, pricingKey: null };

  const match = drivers.find(d =>
    d.vehicle.vehicleCategory.includes(category) &&
    (!isDeliveryFamily || totalKg <= d.capacityKg)
  );
  if (!match) return { category, capacityKg, tooHeavy: false, match: null, pricingKey: null };

  const pricingKey =
    match.vehicle.pricingCategory.find(p => p.includes(category)) ||
    match.vehicle.pricingCategory[0] ||
    null;
  return { category, capacityKg, tooHeavy: false, match, pricingKey };
});

const pricingResults = await Promise.all(
  categoryMatches.map(({ pricingKey }) =>
    pricingKey ? db.collection("pricing").doc(pricingKey).get() : Promise.resolve(null)
  )
);

const DISPLAY_NAMES = {
  delivery_car: "Car", delivery_motorbike: "Motorbike", delivery_bicycle: "Bicycle",
  open_truck: "Open Truck", closed_truck: "Closed Truck",
  economy: "Economy", comfort: "Comfort", premium: "Premium", xl: "XL", xxl: "XXL"
};

let cards = categoryMatches.map(({ category, capacityKg, tooHeavy, match, pricingKey }, i) => {
  if (!match) {
    return {
      category, title: DISPLAY_NAMES[category] || category,
      enabled: false, eta: null, price: null, seats: null,
      image: `${category}.png`,
      capacityKg, tooHeavy, recommended: false,
      distanceKm: null, durationMinutes: null, encodedPolyline: null
    };
  }
  const pricingDoc = pricingResults[i];
  const baseFare = pricingDoc?.exists ? (pricingDoc.data().baseFare || 40) : 40;
  const driverEtaMinutes = Math.max(2, Math.round(match.distance * 2));
  const price = calculateFare(baseFare, tripKm);
  return {
    category, title: DISPLAY_NAMES[category] || category,
    dispatchService: pricingKey, pricingCategory: pricingKey,
    enabled: true, eta: driverEtaMinutes, price,
    seats: serviceType === "ride" ? (match.vehicle.maxSeats || 4) : null,
    image: `${category}.png`,
    capacityKg, tooHeavy: false, recommended: false,
    distanceKm: tripKm,
    durationMinutes: tripDurationMinutes,
    encodedPolyline: tripEncodedPolyline
  };
});

if (isDeliveryFamily) {
  const usable = cards
    .filter(c => c.enabled && !c.tooHeavy)
    .sort((a, b) => (a.capacityKg || 0) - (b.capacityKg || 0));
  if (usable.length) usable[0].recommended = true;

  const rank = (c) => (c.recommended ? 0 : c.enabled && !c.tooHeavy ? 1 : c.tooHeavy ? 3 : 2);
  cards = cards.sort((a, b) => rank(a) - rank(b) || (a.capacityKg || 0) - (b.capacityKg || 0));

  if (!usable.length) {
    // FIX 2: diagnostics
    logZeroDriverDiagnostics("getRideOptions", reasonCounts, rejected);
    console.log("getRideOptions: no drivers", {
      pickupLat, pickupLng, totalKg, serviceType,
      onlineFreeDrivers: onlineFree, withinRadius: drivers.length,
      radiusKm: DRIVER_SEARCH_RADIUS_KM
    });
  }
} else {
  // Non-delivery: also log when no card is enabled
  const anyEnabled = cards.some(c => c.enabled);
  if (!anyEnabled) {
    logZeroDriverDiagnostics("getRideOptions", reasonCounts, rejected);
  }
}

return res.json(cards);

} catch (error) { console.error("Error in /getRideOptions:", error); return res.status(500).json({ error: error.message }); } });

/* =======================================================
   🔄 NEW ENDPOINT: /reroutePolyline
   Recalculates polyline when driver deviates significantly
======================================================= */
app.post("/reroutePolyline", async (req, res) => {
  try {
    const body = req.body || {};
    const driverId = val(body.driverId);
    const orderId = val(body.orderId);
    const currentLat = Number(body.currentLat);
    const currentLng = Number(body.currentLng);
    const phase = val(body.phase); // 'accepted' | 'started' | 'picked_up'

    if (!driverId || !orderId || isNaN(currentLat) || isNaN(currentLng) || !phase) {
      return res.status(400).json({ success: false, error: "Missing required fields" });
    }

    const orderRef = db.collection("orders").doc(orderId);
    const orderDoc = await orderRef.get();
    if (!orderDoc.exists) {
      return res.status(404).json({ success: false, error: "Order not found" });
    }

    const orderData = orderDoc.data() || {};
    const workflowType = val(orderData.workflowType);

    // Only the driver who owns this order may reroute it, and not more often than every 8 seconds
    // (protects the routing quota when a GPS fix is wrong or the app asks twice).
    if (orderData.driverId && orderData.driverId !== driverId) {
      return res.status(403).json({ success: false, error: "Not your order" });
    }
    if (Date.now() - (Number(orderData.lastRerouteAt) || 0) < 8000) {
      return res.json({ success: true, skipped: true });
    }

    // Determine destination based on phase + workflow
    let destLat, destLng;
    let stops = [];

    // first usable number (orders store coordinates in more than one shape)
    const firstNum = (...vals) => {
      for (const v of vals) {
        const n = Number(v);
        if (v !== null && v !== undefined && v !== "" && Number.isFinite(n) && n !== 0) return n;
      }
      return NaN;
    };
    const hintLat = Number(body.destLat);
    const hintLng = Number(body.destLng);
    if (phase === 'accepted') {
      // Driver is heading to pickup (direct_trip) or store (store_delivery)
      if (workflowType === 'store_delivery' || workflowType === 'delivery') {
        destLat = firstNum(orderData.storeLat, orderData.pickupLat, orderData.storeLocation && orderData.storeLocation.lat, orderData.storeLocation && orderData.storeLocation.latitude, orderData.pickupLocation && orderData.pickupLocation.latitude, hintLat);
        destLng = firstNum(orderData.storeLng, orderData.pickupLng, orderData.storeLocation && orderData.storeLocation.lng, orderData.storeLocation && orderData.storeLocation.longitude, orderData.pickupLocation && orderData.pickupLocation.longitude, hintLng);
      } else {
        destLat = firstNum(orderData.pickupLat, orderData.pickupLocation && orderData.pickupLocation.latitude, orderData.pickupLocation && orderData.pickupLocation.lat, hintLat);
        destLng = firstNum(orderData.pickupLng, orderData.pickupLocation && orderData.pickupLocation.longitude, orderData.pickupLocation && orderData.pickupLocation.lng, hintLng);
      }
      // No stops on the driver-to-pickup leg
    } else if (phase === 'started' || phase === 'picked_up') {
      // Driver is heading to dropoff
      destLat = firstNum(orderData.dropLat, orderData.destinationLocation && orderData.destinationLocation.latitude, orderData.destinationLocation && orderData.destinationLocation.lat, hintLat);
      destLng = firstNum(orderData.dropLng, orderData.destinationLocation && orderData.destinationLocation.longitude, orderData.destinationLocation && orderData.destinationLocation.lng, hintLng);
      stops = (orderData.stops || []).filter(
        s => s && Number(s.lat) !== 0 && Number(s.lng) !== 0
      );
    } else {
      return res.status(400).json({ success: false, error: "Invalid phase" });
    }

    if (!Number.isFinite(destLat) || !Number.isFinite(destLng)) {
      console.error(`reroutePolyline: no destination coordinates for order ${orderId} phase=${phase}`);
      return res.status(422).json({ success: false, error: "No destination coordinates" });
    }

    // Get fresh route from current driver position → destination (with stops if applicable)
    const routeData = await getRouteDataWithFallback(currentLat, currentLng, destLat, destLng, stops);

    if (!routeData || !routeData.encodedPolyline) {
      return res.status(500).json({ success: false, error: "Could not compute new route" });
    }

    // Determine which field to update based on phase
    // phase === 'accepted' → updates the driver-to-pickup/store polyline
    // phase === 'started' or 'picked_up' → updates the main trip polyline
    const isPickupLeg = phase === 'accepted';

    // Update Firestore (client app listens here)
    const firestoreUpdate = isPickupLeg
      ? {
          lastRerouteAt: Date.now(),
          driverToPickupPolyline: routeData.encodedPolyline,
          driverToPickupDistanceKm: routeData.distanceKm,
          driverToPickupEtaMinutes: routeData.durationMinutes,
        }
      : {
          lastRerouteAt: Date.now(),
          polyline: routeData.encodedPolyline,
          encodedPolyline: routeData.encodedPolyline,
          distanceKm: routeData.distanceKm,
          durationMinutes: routeData.durationMinutes,
        };

    await orderRef.update(firestoreUpdate);

    // Update RTDB driver_trip_requests node (driver app listens here via useActiveTrip)
    const rtdbUpdate = isPickupLeg
      ? {
          driverToPickupEncodedPolyline: routeData.encodedPolyline,
          driverToPickupDistanceKm: routeData.distanceKm,
          driverToPickupEtaMinutes: routeData.durationMinutes,
        }
      : {
          encodedPolyline: routeData.encodedPolyline,
          tripDistanceKm: routeData.distanceKm,
          tripEtaMinutes: routeData.durationMinutes,
        };

    // Only update a request node that still exists. If it was already removed after accept, update() would
    // re-create it holding just the polyline, and the driver app would show it as a new request pop-up.
    const reqRef = rtdb.ref(`driver_trip_requests/${driverId}/${orderId}`);
    const reqSnap = await reqRef.once("value");
    if (reqSnap.exists()) await reqRef.update(rtdbUpdate);

    console.log(`Rerouted order ${orderId} for driver ${driverId}, phase=${phase}, new polyline length=${routeData.encodedPolyline.length}`);

    return res.json({ success: true, data: { distanceKm: routeData.distanceKm, durationMinutes: routeData.durationMinutes } });

  } catch (error) {
    console.error("Error in /reroutePolyline:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

/* =======================================================
   🔄 NEW ENDPOINT: /updateOrderStops
   Updates stops and recalculates route & fare for an existing order
   Body: { orderId, driverId, stops, selectedVehicle, userId?, dryRun? }
======================================================= */
app.post("/updateOrderStops", async (req, res) => {
  try {
    const body = req.body || {};
    const orderId = val(body.orderId);
    const driverId = val(body.driverId);
    const newStops = body.stops || [];
    const selectedVehicle = body.selectedVehicle || null;
    const dryRun = body.dryRun === true;

    if (!orderId || !driverId) {
      return res.status(400).json({
        success: false,
        error: "Missing orderId or driverId"
      });
    }

    // Validate stops array
    if (!Array.isArray(newStops)) {
      return res.status(400).json({
        success: false,
        error: "stops must be an array"
      });
    }

    const orderRef = db.collection("orders").doc(orderId);
    const orderDoc = await orderRef.get();

    if (!orderDoc.exists) {
      return res.status(404).json({
        success: false,
        error: "Order not found"
      });
    }

    const orderData = orderDoc.data() || {};
    const workflowType = val(orderData.workflowType);

    // Guard: direct_trip only, and only before the trip starts (accepted or arrived)
    if (workflowType !== "direct_trip") {
      return res.status(409).json({
        success: false,
        error: "Stops can only be added before the trip starts"
      });
    }
    if (orderData.status !== "accepted" && orderData.status !== "arrived") {
      return res.status(409).json({
        success: false,
        error: "Stops can only be added before the trip starts"
      });
    }
    if (!orderData.driverId) {
      return res.status(409).json({
        success: false,
        error: "Stops can only be added before the trip starts"
      });
    }

    // Filter out empty/invalid stops
    const validStops = newStops.filter(
      s => s && s.lat && s.lng && Number(s.lat) !== 0 && Number(s.lng) !== 0
    );

    // Get pickup and destination coordinates from the order
    const pickupLat = Number(orderData.pickupLat);
    const pickupLng = Number(orderData.pickupLng);
    const dropLat = Number(orderData.dropLat);
    const dropLng = Number(orderData.dropLng);

    // Recalculate route with new stops
    const routeData = await getRouteDataWithFallback(
      pickupLat,
      pickupLng,
      dropLat,
      dropLng,
      validStops
    );

    if (!routeData || !routeData.encodedPolyline) {
      return res.status(500).json({
        success: false,
        error: "Could not compute route with the new stops"
      });
    }

    // Get the pricing key from order or selectedVehicle
    let pricingKey = orderData.pricingCategory || orderData.dispatchService;

    // If selectedVehicle is provided, use it to look up pricing
    if (selectedVehicle) {
      // Try to get the pricing key from selectedVehicle
      const vehicleDoc = await db
        .collection("pricing")
        .doc(selectedVehicle)
        .get();

      if (vehicleDoc.exists) {
        pricingKey = selectedVehicle;
      } else {
        // Try to find matching pricing category
        const driversSnap = await db
          .collection("drivers")
          .where("uid", "==", driverId)
          .get();

        if (!driversSnap.empty) {
          const driverData = driversSnap.docs[0].data();
          const vehicleCategories = driverData?.vehicle?.pricingCategory || [];
          const matchedKey = vehicleCategories.find(cat =>
            cat.toLowerCase().includes(selectedVehicle.toLowerCase())
          );
          if (matchedKey) {
            pricingKey = matchedKey;
          }
        }
      }
    }

    // If still no pricing key, fallback to order's existing pricing or default
    if (!pricingKey) {
      pricingKey = orderData.pricingCategory ||
                   orderData.dispatchService ||
                   "economy";
    }

    // Get base fare from pricing collection
    let baseFare = 40;
    try {
      const pricingDoc = await db
        .collection("pricing")
        .doc(pricingKey)
        .get();

      if (pricingDoc.exists) {
        baseFare = pricingDoc.data().baseFare || 40;
      }
    } catch (error) {
      console.log("Pricing lookup error:", error);
    }

    // Calculate new fare based on updated distance
    const newFare = calculateFare(baseFare, routeData.distanceKm);

    // For direct_trip, fee equals the full fare
    const newFee = newFare;

    // DRY RUN: return computed result without writing to Firestore or RTDB
    if (dryRun === true) {
      return res.json({
        success: true,
        data: {
          distanceKm: routeData.distanceKm,
          durationMinutes: routeData.durationMinutes,
          fare: newFare,
          total: newFare,
          fee: newFee,
          polyline: routeData.encodedPolyline,
          pricingCategory: pricingKey
        }
      });
    }

    // Update the order document with new stops, route, and fare
    const updateData = {
      stops: validStops,
      polyline: routeData.encodedPolyline,
      encodedPolyline: routeData.encodedPolyline,
      distanceKm: routeData.distanceKm,
      durationMinutes: routeData.durationMinutes,
      fare: newFare,
      total: newFare,
      fee: newFee,
      pricingCategory: pricingKey,
      updatedAt: now()
    };

    await orderRef.update(updateData);

    // Use orderData.driverId for the RTDB path (not body.driverId)
    const rtdbDriverId = orderData.driverId;

    // Also update the driver_trip_requests in RTDB if active
    const rtdbPayload = {
      stops: validStops,
      encodedPolyline: routeData.encodedPolyline,
      tripDistanceKm: routeData.distanceKm,
      tripEtaMinutes: routeData.durationMinutes,
      fare: newFare, total: newFare, fee: newFee,
      "data/stops": validStops,
      "data/fare": newFare, "data/total": newFare, "data/fee": newFee
    };

    await rtdb
      .ref(`driver_trip_requests/${rtdbDriverId}/${orderId}`)
      .update(rtdbPayload)
      .catch(() => {}); // Non-critical if request expired

    console.log(`Order ${orderId} stops updated: ${validStops.length} stops, new fare: ${newFare}`);

    return res.json({
      success: true,
      data: {
        orderId,
        stops: validStops,
        distanceKm: routeData.distanceKm,
        durationMinutes: routeData.durationMinutes,
        fare: newFare,
        polyline: routeData.encodedPolyline,
        pricingCategory: pricingKey
      }
    });

  } catch (error) {
    console.error("Error in /updateOrderStops:", error);
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/* =======================================================
   NEARBY DRIVERS (for the client's background maps)
   GET /nearbyDrivers?lat=&lng=&radiusKm=
   Same rules as ride matching: online, not busy, fresh location,
   approved, has a vehicle. Returns only what the map needs.
======================================================= */
app.get("/nearbyDrivers", async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ success: false, drivers: [] });
    }
    const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 5, 0.5), 15);

    const [onlineSnap, locSnap] = await Promise.all([
      rtdb.ref("drivers_online").once("value"),
      rtdb.ref("driver_locations").once("value"),
    ]);
    const online = onlineSnap.val() || {};
    const locations = locSnap.val() || {};

    const near = [];
    for (const uid of Object.keys(online)) {
      const node = online[uid] || {};
      if (!node.isOnline || node.isBusy) continue;
      const loc = locations[uid];
      if (!loc || !Array.isArray(loc.l) || loc.l.length !== 2) continue;
      if (!locationIsFresh(loc)) continue;
      const dLat = Number(loc.l[0]);
      const dLng = Number(loc.l[1]);
      const km = haversine(lat, lng, dLat, dLng);
      if (!(km <= radiusKm)) continue;
      near.push({ uid, lat: dLat, lng: dLng, km });
    }
    near.sort((a, b) => a.km - b.km);
    const top = near.slice(0, 30);

    const docs = top.length
      ? await db.getAll(...top.map((n) => db.collection("drivers").doc(n.uid)))
      : [];
    const drivers = [];
    docs.forEach((doc, i) => {
      const d = doc.exists ? (doc.data() || {}) : {};
      if (!d.vehicle) return;
      if (d.verificationStatus && d.verificationStatus !== "approved" && !(d.vehicle && d.vehicle.verificationStatus === "approved")) return;
      const cats = Array.isArray(d.vehicle.vehicleCategory) ? d.vehicle.vehicleCategory : [];
      drivers.push({
        id: top[i].uid,
        lat: top[i].lat,
        lng: top[i].lng,
        vehicleCategory: cats[0] || "",
        color: d.vehicle.color || "",
        services: Array.isArray(d.vehicle.services) ? d.vehicle.services : [],
        categories: [].concat(cats, Array.isArray(d.vehicle.pricingCategory) ? d.vehicle.pricingCategory : []),
        icon: (d.vehicle.vehicleIcon || (typeof resolveVehicleIconName === "function" ? resolveVehicleIconName(d.vehicle) : "")) || ""
      });
    });
    return res.json({ success: true, drivers });
  } catch (e) {
    console.log("nearbyDrivers error", e?.message || e);
    return res.status(500).json({ success: false, drivers: [] });
  }
});

/* =======================================================
   HOME
======================================================= */
app.get(
  "/",
  (req, res) => {

    res.send(
      "Backend running 🚀 with ORS routing"
    );
  }
);

/* =======================================================
   START SERVER
======================================================= */
const PORT =
  process.env.PORT || 3000;

// ===== PASTE into index.js ABOVE `app.listen(` =====
// Admin-only: signs a Cloudinary upload. Needs env vars on Render:
//   CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET
// The Platform site must be signed in as a user whose Firebase custom claim `admin` is true.

async function requireAdmin(req, res, next) {
  try {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    if (!m) return res.status(401).json({ error: "Missing token" });
    const decoded = await admin.auth().verifyIdToken(m[1]);
    if (decoded.admin !== true) return res.status(403).json({ error: "Not an admin" });
    req.adminUid = decoded.uid;
    next();
  } catch (e) {
    return res.status(401).json({ error: "Invalid token" });
  }
}

app.post("/admin/upload-signature", requireAdmin, (req, res) => {
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
    return res.status(500).json({ error: "Cloudinary is not configured on the server" });
  }
  const kind = req.body && req.body.kind === "video" ? "video" : "image";
  const timestamp = Math.floor(Date.now() / 1000);
  const params = { folder: "aletwende/content", timestamp };
  // Videos are cut to 5 seconds on Cloudinary's side, whatever the admin uploads.
  if (kind === "video") params.transformation = "eo_5";
  const toSign = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  const signature = crypto.createHash("sha1").update(toSign + CLOUDINARY_API_SECRET).digest("hex");
  res.json({
    cloudName: CLOUDINARY_CLOUD_NAME,
    apiKey: CLOUDINARY_API_KEY,
    resourceType: kind,
    params,
    signature,
  });
});

// ===== Platform site endpoints (needs requireAdmin from admin-upload-snippet.js, pasted above this) =====

const FieldValue = admin.firestore.FieldValue;

// ---- who is this person, for "Hi <name>," ----
function displayNameFor(app, d) {
  d = d || {};
  if (app === "store") return d.storeName || [d.firstName, d.surname].filter(Boolean).join(" ") || "there";
  if (app === "driver") return (d.profile && d.profile.firstName) || d.firstName || "there";
  return String(d.name || d.firstName || "there").split(" ")[0];
}
const APP_COLLECTION = { client: "users", driver: "drivers", store: "stores" };

async function createNotification({ app, uid, title, body, kind, replyAllowed, batchId, audience, extra }) {
  const ref = db.collection("notifications").doc();
  await ref.set({
    app, uid, title, body,
    kind: kind || "direct",
    replyAllowed: !!replyAllowed,
    read: false,
    audience: audience || null,
    batchId: batchId || null,
    from: "aletwende",
    createdAt: FieldValue.serverTimestamp(),
    ...(extra || {}),
  });
  // push (best effort)
  const col = APP_COLLECTION[app];
  try { await pushData(col, uid, { type: "aletwende_message", title, body: String(body).slice(0, 140), notificationId: ref.id }, { ttlMs: 24 * 3600 * 1000 }); } catch (e) {}
  return ref.id;
}

// ---- flags the backend raises for the platform site ----
async function createFlag({ app, uid, kind, severity, summary }) {
  try {
    const col = APP_COLLECTION[app];
    // one open flag per person+kind per 7 days
    const since = Date.now() - 7 * 24 * 3600 * 1000;
    const dup = await db.collection("platformFlags").where("uid", "==", uid).where("kind", "==", kind).where("status", "==", "open").get();
    if (dup.docs.some((x) => (x.data().createdAtMs || 0) > since)) return;
    const snap = await db.collection(col).doc(uid).get();
    const d = snap.exists ? snap.data() : {};
    const snapshot = app === "driver" ? {
      name: [d.profile && d.profile.firstName, d.profile && d.profile.lastName].filter(Boolean).join(" "),
      phone: d.phone || "", email: d.email || "",
      vehicle: { type: d.vehicle && d.vehicle.type, brand: d.vehicle && d.vehicle.brand, model: d.vehicle && d.vehicle.model, color: d.vehicle && d.vehicle.color, plateNumber: d.vehicle && d.vehicle.plateNumber },
      rating: d.rating ?? null, activityScore: d.activityScore ?? null, place: d.place || "",
    } : app === "store" ? {
      storeName: d.storeName || "", owner: [d.firstName, d.surname].filter(Boolean).join(" "),
      phone: d.phone || "", email: d.email || "", category: d.category || "", address: d.address || "", rating: d.rating ?? null,
    } : { name: d.name || "", phone: d.phone || "", email: d.email || "" };
    await db.collection("platformFlags").add({
      app, uid, kind, severity: severity || "warn", summary, snapshot,
      status: "open", createdAt: FieldValue.serverTimestamp(), createdAtMs: Date.now(),
    });
  } catch (e) { console.log("createFlag error", e && e.message); }
}

// ---- approve / reject a driver or store ----
app.post("/admin/review", requireAdmin, async (req, res) => {
  try {
    const { kind, uid, decision, reason } = req.body || {};
    if (!["driver", "store"].includes(kind) || !uid || !["approved", "rejected"].includes(decision)) {
      return res.status(400).json({ error: "bad request" });
    }
    if (decision === "rejected" && !String(reason || "").trim()) return res.status(400).json({ error: "A reason is required" });
    const col = kind === "driver" ? "drivers" : "stores";
    const ref = db.collection(col).doc(String(uid));
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: "not found" });
    const patch = {
      verificationStatus: decision,
      reviewedAt: FieldValue.serverTimestamp(),
      reviewedBy: req.adminUid,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (decision === "rejected") { patch.rejectionReason = String(reason).trim(); }
    else { patch.rejectionReason = FieldValue.delete(); patch.approvedAt = FieldValue.serverTimestamp(); }
    if (kind === "driver") patch["vehicle.verificationStatus"] = decision; // old docs keep a second copy
    await ref.update(patch);
    const name = displayNameFor(kind, snap.data());
    await createNotification({
      app: kind, uid: String(uid), kind: "system",
      title: decision === "approved" ? (kind === "store" ? "Your store has been approved 🥳" : "You're approved 🥳") : "Application not approved",
      body: decision === "approved" ? `Hi ${name}, welcome to Aletwende. You can start now.` : `Hi ${name}, ${String(reason).trim()}`,
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- message one person (name is added automatically) ----
app.post("/admin/message", requireAdmin, async (req, res) => {
  try {
    const { app: target, uid, title, body, replyAllowed } = req.body || {};
    if (!APP_COLLECTION[target] || !uid || !String(title || "").trim() || !String(body || "").trim()) return res.status(400).json({ error: "bad request" });
    const snap = await db.collection(APP_COLLECTION[target]).doc(String(uid)).get();
    if (!snap.exists) return res.status(404).json({ error: "not found" });
    const name = displayNameFor(target, snap.data());
    const id = await createNotification({
      app: target, uid: String(uid), kind: "direct", replyAllowed: !!replyAllowed,
      title: String(title).trim(), body: `Hi ${name},\n\n${String(body).trim()}`,
    });
    res.json({ ok: true, id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- audiences ----
function lc(v) { return String(v || "").toLowerCase(); }
const DRIVER_FILTERS = {
  drivers_all: () => true,
  drivers_bicycle: (d) => lc(d.vehicle && d.vehicle.type).includes("bicycle") || lc(d.vehicleCategory) === "bicycle",
  drivers_motorbike: (d) => lc(d.vehicle && d.vehicle.type).includes("motor") || lc(d.vehicleCategory) === "motorbike",
  drivers_bus: (d) => ["bus", "minibus"].some((k) => lc(d.vehicle && d.vehicle.type).includes(k) || lc(d.vehicleCategory) === k),
  drivers_car: (d) => lc(d.vehicle && d.vehicle.type) === "car",
  drivers_tuktuk: (d) => lc(d.vehicle && d.vehicle.type).includes("tuk"),
  drivers_refrigerated: (d) => !!(d.vehicle && d.vehicle.refrigerationType) || lc(d.vehicle && d.vehicle.type).includes("refrig"),
  drivers_open_truck: (d) => lc(d.vehicle && d.vehicle.type).includes("truck") && lc(d.vehicle && d.vehicle.cargoType).includes("open"),
  drivers_closed_truck: (d) => lc(d.vehicle && d.vehicle.type).includes("truck") && lc(d.vehicle && d.vehicle.cargoType).includes("closed"),
  // Needs a "women driver" choice at registration: profile.gender === "female" or womenDriver === true
  drivers_women: (d) => d.womenDriver === true || lc(d.profile && d.profile.gender) === "female",
};
[20, 40, 50, 60, 80, 90].forEach((n) => {
  DRIVER_FILTERS[`drivers_score_below_${n}`] = (d) => typeof d.activityScore === "number" && d.activityScore < n;
});
const STORE_CATEGORY = { stores_food: "food", stores_clothes: "clothes", stores_hardware: "hardware", stores_market: "market", stores_small_shop: "small_shop" };

async function audienceRecipients(audience) {
  if (audience === "clients_all") {
    const s = await db.collection("users").get();
    return s.docs.map((x) => ({ app: "client", uid: x.id, data: x.data() }));
  }
  if (DRIVER_FILTERS[audience]) {
    const s = await db.collection("drivers").get();
    return s.docs
      .filter((x) => { const d = x.data(); return (d.verificationStatus === "approved" || (d.vehicle && d.vehicle.verificationStatus === "approved")) && DRIVER_FILTERS[audience](d); })
      .map((x) => ({ app: "driver", uid: x.id, data: x.data() }));
  }
  if (audience === "stores_all" || STORE_CATEGORY[audience]) {
    const s = await db.collection("stores").get();
    return s.docs
      .filter((x) => { const d = x.data(); return d.verificationStatus !== "pending" && d.verificationStatus !== "rejected" && (audience === "stores_all" || lc(d.category) === STORE_CATEGORY[audience]); })
      .map((x) => ({ app: "store", uid: x.id, data: x.data() }));
  }
  return null;
}

app.post("/admin/broadcast", requireAdmin, async (req, res) => {
  try {
    const { audience, title, body, dryRun } = req.body || {};
    const list = await audienceRecipients(String(audience));
    if (!list) return res.status(400).json({ error: "unknown audience" });
    if (dryRun) return res.json({ ok: true, count: list.length });
    if (!String(title || "").trim() || !String(body || "").trim()) return res.status(400).json({ error: "title and body required" });
    const batchId = `b_${Date.now()}`;
    let n = 0;
    for (let i = 0; i < list.length; i += 20) {
      await Promise.all(list.slice(i, i + 20).map((r) => createNotification({
        app: r.app, uid: r.uid, kind: "broadcast", audience, batchId,
        title: String(title).trim(), body: String(body).trim(),
      }).then(() => { n++; }).catch(() => {})));
    }
    res.json({ ok: true, count: n, batchId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ===== Client app endpoints: cancel with reason, profile check =====

// code -> label, how many "bad outcomes" it records against the driver's activity score, and platform flag level
const CANCEL_REASONS = {
  LONG_PICKUP:               { label: "Long pickup time",               fault: 1, flag: null },
  CAR_NOT_MOVING:            { label: "Car not moving towards me",      fault: 1, flag: null },
  ACCIDENTAL:                { label: "Accidental request",             fault: 0, flag: null },
  OFF_APP_PAYMENT:           { label: "Driver asked to pay off-the-app", fault: 2, flag: "high" },
  DRIVER_NOT_AT_PICKUP:      { label: "Driver not at pickup point",     fault: 1, flag: null },
  DRIVER_ASKED_CANCEL:       { label: "Driver asked to cancel",         fault: 1, flag: "warn" },
  DRIVER_ASKED_PERSONAL_INFO:{ label: "Driver asked for personal info", fault: 2, flag: "high" },
  OTHER:                     { label: "Other",                          fault: 0, flag: null },
};
const CANCELLABLE_STATUSES = ["accepted", "arriving", "arrived", "started", "in_progress"];

app.post("/cancelTripWithReason", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;
    const { orderId, reasonCode, reasonText } = req.body || {};
    const reason = CANCEL_REASONS[String(reasonCode)];
    if (!orderId || !reason) return res.status(400).json({ error: "orderId and a valid reasonCode are required" });

    const orderRef = db.collection("orders").doc(String(orderId));
    const snap = await orderRef.get();
    if (!snap.exists) return res.status(404).json({ error: "Order not found" });
    const order = snap.data();
    if ((order.userId || order.riderId || order.customerId) !== uid) return res.status(403).json({ error: "Not your order" });
    if (!CANCELLABLE_STATUSES.includes(order.status)) return res.status(409).json({ error: "This trip can no longer be cancelled" });

    const cleanText = String(reasonText || "").trim().slice(0, 300);
    await orderRef.update({
      status: "cancelled",
      cancelledBy: "client",
      cancelReasonCode: String(reasonCode),
      cancellationReason: reason.label + (cleanText ? `: ${cleanText}` : ""),
      cancelledAt: Date.now(),
      updatedAt: Date.now(),
    });
    await db.collection("cancellations").doc(String(orderId)).set({
      orderId: String(orderId), userId: uid, driverId: order.driverId || null,
      statusAtCancel: order.status, reasonCode: String(reasonCode), reason: reason.label, text: cleanText,
      driverFault: reason.fault > 0, createdAt: FieldValue.serverTimestamp(), createdAtMs: Date.now(),
    });

    const driverId = order.driverId;
    if (driverId) {
      try { await updateDriverRequestStatus(driverId, String(orderId), "cancelled"); } catch (e) {}
      // a driver-related reason counts against the activity score (serious ones count twice)
      for (let i = 0; i < reason.fault; i++) { try { await recordDriverOutcome(driverId, "cancelled_driver"); } catch (e) {} }
      if (reason.flag) {
        createFlag({ app: "driver", uid: driverId, kind: "client_reported_" + String(reasonCode).toLowerCase(), severity: reason.flag,
          summary: `Client cancelled: "${reason.label}"${cleanText ? " — " + cleanText : ""}` });
      }
    }
    try { await endCallsForOrder(String(orderId), order); } catch (e) {}

    // many cancellations by the same client -> tell the platform
    try {
      const mine = await db.collection("orders").where("userId", "==", uid).where("status", "==", "cancelled").get();
      const recent = mine.docs.filter((d) => (d.data().cancelledAt || 0) > Date.now() - 24 * 3600 * 1000).length;
      if (recent >= 3) createFlag({ app: "client", uid, kind: "many_cancellations", severity: "warn", summary: `${recent} cancelled trips in the last 24 hours` });
    } catch (e) {}

    res.json({ ok: true });
  } catch (e) {
    console.log("cancelTripWithReason error", e && e.message);
    res.status(500).json({ error: "Could not cancel" });
  }
});


// ===== Client taps "Try again" on the waiting page: restart the search exactly like a fresh confirm =====
app.post("/client/retry-order", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;
    const orderId = String((req.body && req.body.orderId) || "");
    if (!orderId) return res.status(400).json({ error: "orderId required" });
    const ref = db.collection("orders").doc(orderId);
    const snap = await ref.get();
    if (!snap.exists || (snap.data() || {}).userId !== uid) return res.status(403).json({ error: "not your order" });
    const o = snap.data() || {};
    if (o.driverStatus !== "no_driver_found") return res.status(409).json({ error: "order is not waiting for a retry" });
    const isStore = ["store_delivery", "delivery"].includes(val(o.workflowType));
    await ref.update({
      driverId: null,
      driverSnapshot: admin.firestore.FieldValue.delete(),
      excludedDriverIds: [],
      dispatchAttempts: 0,
      status: isStore ? "ready_for_pickup" : "pending",
      driverStatus: "waiting",
      retriedAt: Date.now(),
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "failed" }); }
});

// ===== Driver cancels an accepted trip (accepted / arrived / started) =====
const DRIVER_CANCEL_REASONS = {
  VEHICLE_PROBLEM:   { label: "Vehicle problem", fault: 1 },
  EMERGENCY:         { label: "Emergency", fault: 0 },
  CLIENT_NO_SHOW:    { label: "Customer did not show up", fault: 0 },
  CLIENT_ASKED:      { label: "Customer asked me to cancel", fault: 0 },
  WRONG_ADDRESS:     { label: "Wrong pickup address", fault: 0 },
  UNSAFE:            { label: "I do not feel safe", fault: 0, flag: "warn" },
  TOO_FAR:           { label: "Pickup is too far", fault: 1 },
  OTHER:             { label: "Other", fault: 1 },
};
app.post("/driver/cancel-trip", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;
    const { orderId, reasonCode, reasonText } = req.body || {};
    const reason = DRIVER_CANCEL_REASONS[String(reasonCode)];
    if (!orderId || !reason) return res.status(400).json({ error: "orderId and a valid reasonCode are required" });
    const orderRef = db.collection("orders").doc(String(orderId));
    const snap = await orderRef.get();
    if (!snap.exists) return res.status(404).json({ error: "Order not found" });
    const order = snap.data();
    if (order.driverId !== uid) return res.status(403).json({ error: "Not your trip" });
    if (!CANCELLABLE_STATUSES.includes(order.status)) return res.status(409).json({ error: "This trip can no longer be cancelled" });
    const cleanText = String(reasonText || "").trim().slice(0, 300);
    await orderRef.update({
      status: "cancelled",
      cancelledBy: "driver",
      cancelReasonCode: String(reasonCode),
      cancellationReason: "Driver cancelled: " + reason.label + (cleanText ? " - " + cleanText : ""),
      cancelledAt: Date.now(),
      updatedAt: Date.now(),
    });
    await db.collection("cancellations").doc(String(orderId)).set({
      orderId: String(orderId), userId: order.userId || null, driverId: uid, cancelledBy: "driver",
      statusAtCancel: order.status, reasonCode: String(reasonCode), reason: reason.label, text: cleanText,
      createdAt: FieldValue.serverTimestamp(), createdAtMs: Date.now(),
    });
    try { await updateDriverRequestStatus(uid, String(orderId), "cancelled"); } catch (e) {}
    for (let i = 0; i < reason.fault; i++) { try { await recordDriverOutcome(uid, "cancelled_driver"); } catch (e) {} }
    if (reason.flag) createFlag({ app: "driver", uid, kind: "driver_cancel_" + String(reasonCode).toLowerCase(), severity: reason.flag, summary: `Driver cancelled: "${reason.label}"${cleanText ? " - " + cleanText : ""}` });
    try { await endCallsForOrder(String(orderId), order); } catch (e) {}
    res.json({ ok: true });
  } catch (e) {
    console.log("driver/cancel-trip error", e && e.message);
    res.status(500).json({ error: "Could not cancel" });
  }
});

// Called by the client app after profile edits and on start-up: spots changes and gaps and tells the platform.
app.post("/client/profile-check", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;
    const snap = await db.collection("users").doc(uid).get();
    const d = snap.exists ? snap.data() : {};
    const cur = { name: d.name || "", phone: d.phone || "", email: d.email || "", profilePicture: d.profilePicture || "" };
    const auditRef = db.collection("profileAudit").doc(uid);
    const prev = (await auditRef.get()).data();
    const changed = prev ? Object.keys(cur).filter((k) => (prev[k] || "") !== cur[k]) : [];
    if (changed.length) {
      createFlag({ app: "client", uid, kind: "profile_updated", severity: "info", summary: `Changed: ${changed.join(", ")}` });
    }
    const missing = [];
    if (!cur.name.trim()) missing.push("name");
    if (!cur.phone.trim()) missing.push("phone");
    if (!cur.profilePicture) missing.push("profilePicture");
    if (!cur.email.trim()) missing.push("email");
    if (missing.includes("name")) createFlag({ app: "client", uid, kind: "missing_name", severity: "info", summary: "Client has no name on their profile" });
    if (missing.includes("phone")) createFlag({ app: "client", uid, kind: "missing_phone", severity: "info", summary: "Client has no phone number" });
    if (missing.includes("profilePicture")) createFlag({ app: "client", uid, kind: "missing_profile_image", severity: "info", summary: "Client has no profile picture" });
    await auditRef.set({ ...cur, checkedAt: Date.now() });
    res.json({ ok: true, missing, changed });
  } catch (e) {
    res.status(500).json({ error: "check failed" });
  }
});


// ===== Vehicle picture name (same rule as the client/driver/store apps) =====
function resolveVehicleIconName(v, extraCats) {
  v = v || {};
  const lower = (x) => (Array.isArray(x) ? x : typeof x === "string" && x ? [x] : []).map((t) => String(t).toLowerCase().trim());
  const type = String(v.type || "").toLowerCase().trim();
  const cats = [...lower(v.pricingCategory), ...lower(v.vehicleCategory), ...lower(extraCats)];
  const has = (t) => cats.some((c) => c.includes(t));
  let base = "car";
  if (type === "bicycle" || type === "cyclist" || has("bicycle")) base = "bicycle";
  else if (type === "motorbike" || type === "motorcycle" || has("motorbike")) base = "motorbike";
  else if (type === "minibus" || type === "bus" || has("xxl") || cats.includes("bus")) base = "bus";
  else if (type === "truck" || has("truck")) {
    const refrigerated = String(v.refrigerationType || "").toLowerCase() === "refrigerated" || has("refrigerated");
    const open = String(v.cargoType || "").toLowerCase() === "open" || has("open_truck");
    base = refrigerated ? "truck" : open ? "open" : "closed";
  } else if (String(v.brand || "").toLowerCase() === "women") return "acarg";
  const c = String(v.color || "").toLowerCase().trim();
  let col = "b";
  if (c === "bl" || c === "r" || c === "g" || c === "w" || c === "b") col = c;
  else if (c.includes("blue") || c.includes("navy")) col = "bl";
  else if (c.includes("red") || c.includes("burgundy")) col = "r";
  else if (c.includes("white") || c.includes("beige")) col = "w";
  else if (c.includes("gray") || c.includes("grey") || c.includes("silver")) col = "g";
  const VAR = { bicycle: ["b", "bl", "r"], motorbike: ["b", "bl", "r"], bus: ["b", "bl", "g", "w"] };
  const allowed = VAR[base] || ["b", "bl", "g", "r", "w"];
  return "a" + base + (allowed.includes(col) ? col : "b");
}

// ===== Client offers: food promo, free 26th ride, surge/peak pricing =====
// Tunable from Firestore doc appConfig/pricing (all optional):
//   foodPromoPercent (30), foodPromoOrders (how many orders the promo covers; 0 = unlimited),
//   freeRideEvery (25), freeRideValueK (15), ridePerKmK (K per km; if set, free km = floor(valueK/perKm)),
//   freeRideMaxKm (3, used when ridePerKmK is missing),
//   surgeActive (false), surgeMultiplier (1), surgeReason ("High demand"),
//   peakWindows: [{ start:"06:30", end:"09:00", multiplier:1.2, label:"Morning rush" }]  (Lusaka time, UTC+2)
async function loadPricingConfig() {
  try { const s = await db.collection("appConfig").doc("pricing").get(); return s.exists ? s.data() : {}; } catch (e) { return {}; }
}
function currentSurge(cfg) {
  const out = { active: false, multiplier: 1, reason: "" };
  if (cfg.surgeActive && Number(cfg.surgeMultiplier) > 1) {
    return { active: true, multiplier: Number(cfg.surgeMultiplier), reason: String(cfg.surgeReason || "High demand") };
  }
  const wins = Array.isArray(cfg.peakWindows) ? cfg.peakWindows : [];
  const lusaka = new Date(Date.now() + 2 * 3600 * 1000);
  const mins = lusaka.getUTCHours() * 60 + lusaka.getUTCMinutes();
  const toMin = (t) => { const [h, m] = String(t || "0:0").split(":"); return Number(h) * 60 + Number(m || 0); };
  for (const w of wins) {
    if (mins >= toMin(w.start) && mins < toMin(w.end) && Number(w.multiplier) > 1) {
      return { active: true, multiplier: Number(w.multiplier), reason: String(w.label || "Peak time") };
    }
  }
  return out;
}
async function countCompletedRides(uid) {
  const snap = await db.collection("orders").where("userId", "==", uid).where("status", "==", "completed").get();
  let count = 0, lastFreeUsedAt = 0;
  snap.docs.forEach((d) => {
    const o = d.data();
    const isRide = !o.serviceType || String(o.serviceType).toLowerCase() === "ride";
    if (!isRide) return;
    count++;
    if (o.isFreeRide) lastFreeUsedAt = Math.max(lastFreeUsedAt, Number(o.completedAt) || Number(o.updatedAt) || 0);
  });
  return { count, lastFreeUsedAt };
}

// ---- Personal promos -------------------------------------------------------------------
// Every customer gets a promo that fits how much they have used Aletwende lately, like other
// e-hailing apps: people who have not ridden for a while get the biggest discount, regular riders a
// smaller one. A promo covers a few rides/orders, caps the discount per ride (in Kwacha), expires, and
// after it is used up or expired a new one is issued only after a cool-down. Nothing to activate.
// Tunable in Firestore doc appConfig/pricing (all optional):
//   promoValidDays (14), promoCooldownDays (7), ridePromoEnabled / foodPromoEnabled (true),
//   ridePromoTiers / foodPromoTiers: [{ minRecent, percent, uses, maxK }]  (recent = completed in last 30 days)
const DEFAULT_PROMO_TIERS = {
  ride: [
    { minRecent: 7, percent: 5, uses: 2, maxK: 15 },
    { minRecent: 3, percent: 10, uses: 2, maxK: 20 },
    { minRecent: 1, percent: 20, uses: 3, maxK: 25 },
    { minRecent: 0, percent: 30, uses: 3, maxK: 30 },
  ],
  food: [
    { minRecent: 7, percent: 5, uses: 2, maxK: 10 },
    { minRecent: 3, percent: 10, uses: 2, maxK: 15 },
    { minRecent: 1, percent: 20, uses: 2, maxK: 20 },
    { minRecent: 0, percent: 30, uses: 2, maxK: 25 },
  ],
};
const PROMO_FAILED_STATUSES = ["cancelled", "cancelled_pending_refund", "rejected", "declined", "missed", "no_driver_found"];
async function recentActivity(uid, nowMs) {
  const since = nowMs - 30 * 24 * 3600 * 1000;
  let rides = 0, food = 0;
  try {
    const snap = await db.collection("orders").where("userId", "==", uid).where("status", "in", ["completed", "delivered", "rated"]).get();
    snap.docs.forEach((d) => {
      const o = d.data() || {};
      const at = Number(o.completedAt) || Number(o.updatedAt) || Number(o.createdAt) || 0;
      if (at && at < since) return;
      if (o.storeId) food++;
      else if (!o.serviceType || String(o.serviceType).toLowerCase() === "ride") rides++;
    });
  } catch (e) { console.log("recentActivity error", e && e.message); }
  return { rides, food };
}
async function promoState(kind, offers, cfg, recentCount, patch, nowMs) {
  const key = kind + "Promo";
  const off = { active: false, percent: 0, left: 0, total: 0, maxK: 0, expiresAt: null, nextAt: null };
  if (cfg[key + "Enabled"] === false) return off;
  const validMs = (Number(cfg.promoValidDays) > 0 ? Number(cfg.promoValidDays) : 14) * 24 * 3600 * 1000;
  const coolMs = (Number.isFinite(Number(cfg.promoCooldownDays)) && cfg.promoCooldownDays !== undefined ? Number(cfg.promoCooldownDays) : 7) * 24 * 3600 * 1000;
  let p = offers[key];
  if (p && Array.isArray(p.orders)) {
    // orders that were cancelled / rejected / never happened do not use up the promo
    let used = 0;
    const docs = await Promise.all(p.orders.slice(0, 20).map((id) => db.collection("orders").doc(String(id)).get().catch(() => null)));
    docs.forEach((d) => { if (d && d.exists && !PROMO_FAILED_STATUSES.includes(String((d.data() || {}).status || ""))) used++; });
    p = { ...p, used };
  }
  if (p && p.expiresAt) {
    const left = Math.max(0, (Number(p.uses) || 0) - (Number(p.used) || 0));
    const live = nowMs < Number(p.expiresAt) && left > 0;
    if (live) {
      return { active: true, percent: p.percent, left, total: p.uses, maxK: p.maxK, expiresAt: Number(p.expiresAt), nextAt: null };
    }
    // finished: note when, and wait out the cool-down before a new one
    let endedAt = Number(p.endedAt) || 0;
    if (!endedAt) {
      endedAt = left === 0 ? nowMs : Number(p.expiresAt);
      patch["offers." + key + ".endedAt"] = endedAt;
    }
    if (nowMs < endedAt + coolMs) return { ...off, nextAt: endedAt + coolMs };
  }
  const tiers = (Array.isArray(cfg[key + "Tiers"]) && cfg[key + "Tiers"].length ? cfg[key + "Tiers"] : DEFAULT_PROMO_TIERS[kind])
    .map((t) => ({ minRecent: Number(t.minRecent) || 0, percent: Number(t.percent) || 0, uses: Number(t.uses) || 1, maxK: Number(t.maxK) || 0 }))
    .sort((a, b) => b.minRecent - a.minRecent);
  const tier = tiers.find((t) => recentCount >= t.minRecent);
  if (!tier || tier.percent <= 0) return off;
  const fresh = { percent: tier.percent, uses: tier.uses, maxK: tier.maxK, issuedAt: nowMs, expiresAt: nowMs + validMs, orders: [] };
  delete patch["offers." + key + ".endedAt"];
  patch["offers." + key] = fresh;
  return { active: true, percent: fresh.percent, left: fresh.uses, total: fresh.uses, maxK: fresh.maxK, expiresAt: fresh.expiresAt, nextAt: null };
}

app.post("/client/offers", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;
    const cfg = await loadPricingConfig();
    const userRef = db.collection("users").doc(uid);
    const u = (await userRef.get()).data() || {};
    const offers = u.offers || {};
    const patch = {};

    // ---- personal promos (rides + food): the backend decides, per person, automatically ----
    const nowMs = Date.now();
    const recent = await recentActivity(uid, nowMs);
    const ridePromo = await promoState("ride", offers, cfg, recent.rides, patch, nowMs);
    const foodPromo = await promoState("food", offers, cfg, recent.food, patch, nowMs);

    // ---- free ride after N completed rides ----
    const every = Number(cfg.freeRideEvery) > 0 ? Number(cfg.freeRideEvery) : 25;
    const valueK = Number(cfg.freeRideValueK) > 0 ? Number(cfg.freeRideValueK) : 15;
    const maxKm = Number(cfg.ridePerKmK) > 0 ? Math.max(1, Math.floor(valueK / Number(cfg.ridePerKmK))) : (Number(cfg.freeRideMaxKm) || 3);
    const { count, lastFreeUsedAt } = await countCompletedRides(uid);
    let baseline = Number(offers.freeRideBaseline) || 0;
    // a free ride was completed since we last looked -> restart the count from now
    if (lastFreeUsedAt > (Number(offers.freeRideUsedAt) || 0)) {
      baseline = count;
      patch["offers.freeRideBaseline"] = count;
      patch["offers.freeRideUsedAt"] = lastFreeUsedAt;
      patch["offers.freeRideNotified"] = false;
    }
    const progress = Math.max(0, count - baseline);
    const freeActive = progress >= every;
    if (freeActive && !offers.freeRideNotified) {
      patch["offers.freeRideNotified"] = true;
      try {
        await createNotification({ app: "client", uid, kind: "system", title: "Your free trip is ready 🎉",
          body: `You've completed ${every} rides. Your next trip is free, for an address up to ${maxKm} km away.` });
      } catch (e) {}
    }
    if (Object.keys(patch).length) { await userRef.set({ offers: {} }, { merge: true }); await userRef.update(patch); }

    res.json({
      ok: true,
      ridePromo,
      foodPromo,
      freeRide: { active: freeActive, progress: Math.min(progress, every), needed: every, maxKm, valueK },
      surge: currentSurge(cfg),
    });
  } catch (e) {
    console.log("client/offers error", e && e.message);
    res.status(500).json({ error: "offers failed" });
  }
});

// Old clients called this to switch the food promo on. Promos are automatic now, so it is a no-op.
app.post("/client/activate-food-promo", async (req, res) => {
  const uid = await requireCallUser(req, res);
  if (!uid) return;
  res.json({ ok: true, automatic: true });
});

// The client tells us which order used a promo. The order only counts while it is still alive
// (cancelled / rejected orders give the promo back).
app.post("/client/promo-used", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;
    const kind = req.body && req.body.kind === "food" ? "food" : "ride";
    const orderId = String((req.body && req.body.orderId) || "");
    if (!orderId) return res.status(400).json({ error: "orderId required" });
    const o = await db.collection("orders").doc(orderId).get();
    if (!o.exists || (o.data() || {}).userId !== uid) return res.status(403).json({ error: "not your order" });
    const userRef = db.collection("users").doc(uid);
    await userRef.set({ offers: {} }, { merge: true });
    await userRef.update({ ["offers." + kind + "Promo.orders"]: FieldValue.arrayUnion(orderId) });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "failed" }); }
});
// Backward compatible name used by the previous client build.
app.post("/client/food-promo-used", async (req, res) => {
  try {
    const uid = await requireCallUser(req, res);
    if (!uid) return;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "failed" }); }
});

// ===== Clean up orders a store rejected (nothing happened, so nothing is kept) =====
// A store rejecting with "still closed" or "out of stock" leaves a useless order behind.
// Give the client a couple of minutes to read the message, then delete it.
const REJECT_KEEP_MS = 2 * 60 * 1000;
async function sweepRejectedStoreOrders() {
  try {
    const snap = await db.collection("orders").where("status", "==", "rejected").limit(50).get();
    const now = Date.now();
    for (const d of snap.docs) {
      const o = d.data() || {};
      if (!o.storeId) continue;
      if (!["still_closed", "out_of_stock"].includes(String(o.rejectionReason || ""))) continue;
      const t = o.rejectedAt;
      const ms = t && typeof t.toMillis === "function" ? t.toMillis() : Number(t) || Number(o.updatedAt) || 0;
      if (ms && now - ms < REJECT_KEEP_MS) continue;
      await d.ref.delete();
    }
  } catch (e) {
    console.log("sweepRejectedStoreOrders error", e && e.message);
  }
}
setInterval(sweepRejectedStoreOrders, 60 * 1000);

// ===== Tell the store when an order it was working on gets cancelled (works even when its app is closed) =====
function startCancelledStoreOrderWatcher() {
  try {
    db.collection("orders").where("status", "in", ["cancelled", "cancelled_pending_refund"]).onSnapshot((snap) => {
      snap.docChanges().forEach(async (ch) => {
        try {
          if (ch.type === "removed") return;
          const o = ch.doc.data() || {};
          if (!o.storeId || o.storeCancelNotified) return;
          // ignore the first snapshot's old history: only react to cancellations from the last 2 minutes
          const changedMs = ch.doc.updateTime ? ch.doc.updateTime.toMillis() : 0;
          if (!changedMs || Date.now() - changedMs > 120000) return;
          const won = await db.runTransaction(async (t) => {
            const fresh = await t.get(ch.doc.ref);
            const d = fresh.data() || {};
            if (!["cancelled", "cancelled_pending_refund"].includes(d.status) || d.storeCancelNotified || d.storeCancelNotifiedAt) return false;
            t.update(ch.doc.ref, { storeCancelNotified: true, storeCancelNotifiedAt: Date.now() });
            return true;
          });
          if (!won) return;
          const by = o.cancelledBy === "driver" ? "the driver" : "the customer";
          await pushToStore(o.storeId, {
            title: "Order cancelled",
            body: `Order #${orderLabel(ch.doc.id, o)} was cancelled by ${by}.`,
            data: { type: "order_cancelled", orderId: String(ch.doc.id) },
          });
          await pushData("stores", o.storeId, { type: "order_ended", orderId: String(ch.doc.id) }, { ttlMs: 30000 });
        } catch (e) { console.log("cancelled-order watcher item error", e && e.message); }
      });
    }, (e) => console.log("cancelled-order watcher error", e && e.message));
  } catch (e) { console.log("cancelled-order watcher failed", e && e.message); }
}
startCancelledStoreOrderWatcher();


/* =======================================================
   YAPAZED BRIDGE
   YapaZed has its own Firebase project. This backend checks YapaZed sign-in tokens with a second
   firebase-admin app, creates the delivery order in the Aletwende database (so the normal driver
   dispatch picks it up) and mirrors status + driver position back into YapaZed's own Firestore
   (deliveries/{orderId}) where the YapaZed app listens.
   Env: YAPAZED_SERVICE_ACCOUNT_JSON (service account of the YapaZed Firebase project)
        YZ_PLATFORM_FEE (default 3)   YZ_PREPAID_ENABLED=1 only after a payment provider is connected
======================================================= */
let yzAuth = null;
let yzDb = null;
let yzWhy = "YAPAZED_SERVICE_ACCOUNT_JSON is missing on this server";
try {
  const rawYz = process.env.YAPAZED_SERVICE_ACCOUNT_JSON;
  if (rawYz) {
    const yzApp = admin.initializeApp({ credential: admin.credential.cert(JSON.parse(rawYz)) }, "yapazed");
    yzAuth = yzApp.auth();
    yzDb = yzApp.firestore();
    yzWhy = "ok";
    console.log("YapaZed bridge ready");
  } else {
    console.log("YapaZed bridge disabled (YAPAZED_SERVICE_ACCOUNT_JSON missing)");
  }
} catch (e) {
  yzWhy = "YAPAZED_SERVICE_ACCOUNT_JSON could not be read: " + String(e?.message || e).slice(0, 120);
  console.log("YapaZed bridge init failed:", e?.message || e);
}
const YZ_MAX_KM = Number(process.env.YZ_MAX_KM || 60);
const YZ_PLATFORM_FEE = Number(process.env.YZ_PLATFORM_FEE || 3);
const YZ_VEHICLES = ["delivery_bicycle", "delivery_motorbike", "delivery_car"];
const YZ_DELIVERABLE = ["clothes", "shoes", "electronics", "garden", "jewellery"];
const YZ_CANCEL_FEE = Number(process.env.YZ_CANCEL_FEE || 3);
const YZ_CANCELLABLE = ["pending", "ready_for_pickup", "accepted", "at_store"];

async function yzUser(req, res) {
  try {
    if (!yzAuth) { res.status(503).json({ success: false, error: "YapaZed bridge is not configured: " + yzWhy }); return null; }
    const m = String(req.headers.authorization || "").match(/^Bearer (.+)$/i);
    if (!m) { res.status(401).json({ success: false, error: "Missing sign-in token." }); return null; }
    const decoded = await yzAuth.verifyIdToken(m[1]);
    if (decoded.firebase && decoded.firebase.sign_in_provider === "anonymous") {
      res.status(403).json({ success: false, error: "Please log in to use delivery." }); return null;
    }
    return decoded;
  } catch (e) {
    res.status(401).json({ success: false, error: "Invalid or expired sign-in." });
    return null;
  }
}

function yzPoint(p) {
  const lat = Number(p && p.lat), lng = Number(p && (p.lng ?? p.lon));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng, address: String((p && p.address) || "").slice(0, 200) };
}

// ---------- price + ETA (one quote, same numbers shown in YapaZed summary, waiting and tracking pages) ----------
function yzPricedVehicle(kg) { return kg > 25 ? "delivery_car" : "delivery_motorbike"; }
const YZ_MIN_PER_KM = 2.5; // average courier speed (~24 km/h) used for the driver-to-item ETA

async function yzNearestDriver(pickup, kg) {
  try {
    const [onlineSnap, locSnap, driversSnap] = await Promise.all([
      rtdb.ref("drivers_online").once("value"), rtdb.ref("driver_locations").once("value"), db.collection("drivers").get()
    ]);
    const online = onlineSnap.val() || {}, locations = locSnap.val() || {};
    let best = null;
    driversSnap.forEach((doc) => {
      const d = doc.data() || {}; const uid = d.uid || doc.id; if (!uid) return;
      const r = evaluateDriver(uid, d, online, locations, { dispatchService: "delivery_any", pickupLat: pickup.lat, pickupLng: pickup.lng, totalKg: kg, excludedDriverIds: [] });
      if (r.ok && (!best || r.distanceKm < best.km)) best = { km: r.distanceKm, vehicle: d.vehicle || {} };
    });
    if (!best) return { driversAvailable: false, etaPickupMin: 8, vehicleIcon: "" };
    return { driversAvailable: true, etaPickupMin: Math.max(2, Math.round(best.km * YZ_MIN_PER_KM)), vehicleIcon: resolveVehicleIconName(best.vehicle) };
  } catch (e) { return { driversAvailable: false, etaPickupMin: 8, vehicleIcon: "" }; }
}

async function yzQuoteCore(pickup, dropoff, kg) {
  const vehicle = yzPricedVehicle(kg);
  const [route, pricingDoc, near] = await Promise.all([
    getRouteDataWithFallback(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng),
    db.collection("pricing").doc(vehicle).get().catch(() => null),
    yzNearestDriver(pickup, kg)
  ]);
  if (Number(route.distanceKm) > YZ_MAX_KM) throw new Error(`This delivery is ${Math.round(route.distanceKm)} km, which is too far. Deliveries are limited to ${YZ_MAX_KM} km. Change the delivery address to somewhere closer.`);
  const baseFare = pricingDoc && pricingDoc.exists ? (Number(pricingDoc.data().baseFare) || 40) : 40;
  const durationMinutes = Math.max(1, Math.round(Number(route.durationMinutes) || route.distanceKm * YZ_MIN_PER_KM));
  return {
    vehicle, deliveryFee: calculateFare(baseFare, route.distanceKm), distanceKm: route.distanceKm, durationMinutes,
    encodedPolyline: route.encodedPolyline || null,
    etaPickupMin: near.etaPickupMin, driversAvailable: near.driversAvailable, vehicleIcon: near.vehicleIcon,
    arriveByMs: Date.now() + (near.etaPickupMin + durationMinutes) * 60000
  };
}

function yzItems(raw) {
  const list = Array.isArray(raw) ? raw.slice(0, 20) : [];
  return list.map((i) => ({
    listingId: String(i.listingId || "").slice(0, 80),
    name: String(i.title || i.name || "Item").slice(0, 120),
    price: Math.max(0, Number(i.price) || 0),
    quantity: Math.max(1, Math.min(50, Number(i.quantity) || 1)),
    image: String(i.image || "").slice(0, 400)
  })).filter((i) => i.listingId);
}

async function yzLoadItems(items) {
  const out = [];
  let seller = null;
  for (const it of items) {
    const snap = await yzDb.collection("listings").doc(it.listingId).get();
    if (!snap.exists) throw new Error("An item is no longer available.");
    const l = snap.data() || {};
    if (l.status !== "approved") throw new Error("An item is not available for sale.");
    if (seller && seller !== l.owner) throw new Error("You can only order from one seller at a time.");
    seller = l.owner;
    if (!YZ_DELIVERABLE.includes(String(l.cat))) throw new Error("This kind of listing cannot be delivered.");
    out.push({ ...it, cat: String(l.cat), weightKg: Math.max(0, Number(l.weightKg) || 0), name: String(l.title || it.name), price: Number(l.price) || 0, image: (l.images && l.images[0]) || it.image,
      lat: Number(l.lat), lng: Number(l.lng), address: String(l.address || [l.street, l.area, l.town].filter(Boolean).join(", ")) });
  }
  if (!out.length || !seller) throw new Error("No items selected.");
  return { items: out, sellerId: seller };
}


const yzKg = (items) => items.reduce((s, i) => s + (i.weightKg || 0) * i.quantity, 0);

// Tapping "Order delivery" in YapaZed calls this at once; the summary page just draws what comes back.
// Voice token for YapaZed app-to-app calls. Only the two people on an accepted call can get one.
app.post("/api/agora/token", async (req, res) => {
  const user = await yzUser(req, res);
  if (!user) return;
  try {
    const channel = String((req.body && req.body.channel) || "");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(channel)) return res.status(400).json({ success: false, error: "Missing call id." });
    const snap = await yzDb.collection("calls").doc(channel).get();
    const call = snap.data();
    if (!call || (call.from !== user.uid && call.to !== user.uid)) return res.status(403).json({ success: false, error: "This is not your call." });
    if (call.status !== "accepted") return res.status(409).json({ success: false, error: "This call has ended." });
    const c = buildCallCredentials(channel, user.uid);
    res.json({ success: true, appId: c.appId, token: c.token, agoraUid: c.uid });
  } catch (e) {
    console.log("yz agora token error", e?.message || e);
    res.status(500).json({ success: false, error: e?.message || "Could not start the call." });
  }
});

// The receiving phone calls this after it has started ringing, so the caller sees "Ringing"
app.post("/yz/ringing", async (req, res) => {
  const id = String((req.body && req.body.id) || ""), key = req.body && req.body.key;
  if (!yzDb || !key || !global.yzRingKeys || global.yzRingKeys.get(id) !== key) return res.status(403).json({ success: false });
  try {
    const ref = yzDb.collection("calls").doc(id);
    await yzDb.runTransaction(async (t) => { const d = await t.get(ref); if (d.data()?.status === "ringing") t.update(ref, { status: "alerting" }); });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false }); }
});

// Open https://<your-render-url>/yz/health in a browser to see if the bridge is switched on.
app.get("/yz/health", (req, res) => res.json({ bridgeReady: !!yzDb, reason: yzWhy, agoraReady: !!(process.env.AGORA_APP_ID && process.env.AGORA_APP_CERTIFICATE), payTest: process.env.YZ_PAY_TEST === "1", maxKm: YZ_MAX_KM, platformFee: YZ_PLATFORM_FEE, cancelFee: YZ_CANCEL_FEE }));

// Turns the phone's GPS point into a real street address for the delivery destination.
const yzRevCache = new Map();
app.post("/yz/reverse", async (req, res) => {
  const user = await yzUser(req, res); if (!user) return;
  const p = yzPoint(req.body);
  if (!p) return res.status(400).json({ success: false, error: "Bad location." });
  const key = p.lat.toFixed(4) + "," + p.lng.toFixed(4);
  if (yzRevCache.has(key)) return res.json({ success: true, address: yzRevCache.get(key) });
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${p.lat}&lon=${p.lng}`, { headers: { "User-Agent": "Aletwende-YapaZed/1.0 (support@aletwende.com)", "Accept-Language": "en" } });
    const j = await r.json();
    const a = j.address || {};
    const parts = [a.house_number && a.road ? a.house_number + " " + a.road : a.road, a.neighbourhood || a.suburb, a.city || a.town || a.village || a.county, a.state, a.country].filter(Boolean);
    const address = parts.length ? parts.join(", ") : (j.display_name || "My current location");
    if (yzRevCache.size > 500) yzRevCache.clear();
    yzRevCache.set(key, address);
    return res.json({ success: true, address });
  } catch (e) { return res.json({ success: true, address: "My current location" }); }
});

app.post("/yz/quote", async (req, res) => {
  const user = await yzUser(req, res); if (!user) return;
  try {
    const b = req.body || {};
    const dropoff = yzPoint(b.dropoff);
    if (!dropoff) return res.status(400).json({ success: false, error: "Add the delivery address." });
    const { items, sellerId } = await yzLoadItems(yzItems(b.items));
    const pickup = yzPoint({ lat: items[0].lat, lng: items[0].lng, address: items[0].address });
    if (!pickup) return res.status(400).json({ success: false, error: "This listing has no pickup location." });
    const kg = yzKg(items);
    const q = await yzQuoteCore(pickup, dropoff, kg);
    const itemsTotal = items.reduce((s, i) => s + i.price * i.quantity, 0);
    const mode = b.mode === "seller" ? "seller" : "buyer";
    return res.json({ success: true, mode, sellerId, ...q, pickup, dropoff, totalKg: kg, itemsTotal, platformFee: YZ_PLATFORM_FEE,
      total: itemsTotal + q.deliveryFee, sellerReceives: Math.max(0, itemsTotal - YZ_PLATFORM_FEE),
      cancelFee: YZ_CANCEL_FEE, items: items.map((i) => ({ name: i.name, price: i.price, quantity: i.quantity, image: i.image })) });
  } catch (e) {
    return res.status(400).json({ success: false, error: e.message || "Could not price this delivery." });
  }
});

// Mobile money / card. No provider is connected yet: it only succeeds in test mode (YZ_PAY_TEST=1).
app.post("/yz/pay", async (req, res) => {
  const user = await yzUser(req, res); if (!user) return;
  try {
    const b = req.body || {};
    const provider = String(b.provider || "").slice(0, 20);
    if (!["mtn", "airtel", "zamtel", "card"].includes(provider)) return res.status(400).json({ success: false, error: "Choose a payment method." });
    const { items } = await yzLoadItems(yzItems(b.items));
    const dropoff = yzPoint(b.dropoff); if (!dropoff) return res.status(400).json({ success: false, error: "Add the delivery address." });
    const pickup = yzPoint({ lat: items[0].lat, lng: items[0].lng });
    const q = await yzQuoteCore(pickup, dropoff, yzKg(items));
    const amount = items.reduce((s, i) => s + i.price * i.quantity, 0) + q.deliveryFee;
    if (process.env.YZ_PAY_TEST !== "1") {
      return res.status(503).json({ success: false, error: "Payments are not switched on yet. Please try again later." });
    }
    const ref = await db.collection("yzPayments").add({ uid: user.uid, provider, phone: String(b.phone || "").slice(0, 20), amount,
      status: "held", orderId: null, test: true, createdAt: now() });
    return res.json({ success: true, paymentId: ref.id, amount });
  } catch (e) {
    return res.status(400).json({ success: false, error: e.message || "Payment failed." });
  }
});

app.post("/yz/orders", async (req, res) => {
  const user = await yzUser(req, res); if (!user) return;
  try {
    const b = req.body || {};
    const mode = b.mode === "seller" ? "seller" : "buyer";
    const { items, sellerId } = await yzLoadItems(yzItems(b.items));
    const buyerId = mode === "seller" ? String(b.buyerId || "") : user.uid;
    if (mode === "seller" && user.uid !== sellerId) return res.status(403).json({ success: false, error: "Only the seller can request this delivery." });
    if (mode === "seller" && !buyerId) return res.status(400).json({ success: false, error: "Choose the buyer." });
    if (buyerId === sellerId) return res.status(400).json({ success: false, error: "Buyer and seller must be different people." });

    const pickup = yzPoint({ lat: items[0].lat, lng: items[0].lng, address: items[0].address });
    const dropoff = yzPoint(b.dropoff);
    if (!pickup || !dropoff) return res.status(400).json({ success: false, error: "Pickup and delivery locations are needed." });

    const open = await db.collection("orders").where("yzSellerId", "==", sellerId)
      .where("status", "in", ["pending", "ready_for_pickup", "accepted", "at_store", "picked_up"]).limit(1).get();
    if (!open.empty) return res.status(409).json({ success: false, error: "This seller already has a delivery in progress." });

    const kg = yzKg(items);
    const q = await yzQuoteCore(pickup, dropoff, kg);
    const itemsTotal = items.reduce((s, i) => s + i.price * i.quantity, 0);
    const total = itemsTotal + q.deliveryFee;

    let payRef = null;
    if (mode === "buyer") {
      payRef = db.collection("yzPayments").doc(String(b.paymentId || "_"));
      const p = await payRef.get();
      const pd = p.data() || {};
      if (!p.exists || pd.uid !== user.uid || pd.status !== "held" || pd.orderId) return res.status(402).json({ success: false, error: "Please pay first." });
      if (Number(pd.amount) + 0.001 < total) return res.status(402).json({ success: false, error: "The price changed. Please pay again." });
    }

    const [sellerSnap, buyerSnap, sellerPriv, buyerPriv] = await Promise.all([
      yzDb.collection("users").doc(sellerId).get(), yzDb.collection("users").doc(buyerId).get(),
      yzDb.collection("private").doc(sellerId).get(), yzDb.collection("private").doc(buyerId).get()
    ]);
    const seller = sellerSnap.data() || {}, buyer = buyerSnap.data() || {};
    const sellerPhone = String((sellerPriv.data() || {}).phone || seller.phone || "");
    const buyerPhone = String(b.buyerPhone || (buyerPriv.data() || {}).phone || buyer.phone || "");

    const order = {
      source: "yapazed", yzMode: mode, yzSellerId: sellerId, yzBuyerId: buyerId,
      serviceType: "delivery", workflowType: "store_delivery",
      dispatchService: "delivery_any",            // any delivery vehicle near the item (bicycle, motorbike or car)
      pricingCategory: q.vehicle, selectedVehicle: q.vehicle, totalKg: kg,
      userId: `yz_${buyerId}`, userName: String(buyer.name || b.buyerName || "Buyer"), userPhone: buyerPhone,
      storeName: `${seller.name || "Seller"} (YapaZed)`, storePhone: sellerPhone,
      pickupAddress: pickup.address, pickupLat: pickup.lat, pickupLng: pickup.lng, storeLat: pickup.lat, storeLng: pickup.lng,
      destinationAddress: dropoff.address, dropLat: dropoff.lat, dropLng: dropoff.lng,
      items: items.map((i) => ({ name: i.name, price: i.price, quantity: i.quantity, image: i.image })),
      subtotal: itemsTotal, fee: q.deliveryFee, total,
      currency: "ZMW", distanceKm: q.distanceKm, estimatedTime: q.durationMinutes, encodedPolyline: q.encodedPolyline,
      paymentMethod: mode === "seller" ? "cash_on_delivery" : "prepaid_held", paymentId: payRef ? payRef.id : null,
      collectFromBuyer: mode === "seller" ? total : 0,
      driverPaysSeller: mode === "seller" ? Math.max(0, itemsTotal - YZ_PLATFORM_FEE) : 0,
      platformFee: YZ_PLATFORM_FEE,
      notes: String(b.notes || "").slice(0, 300),
      driverId: null, driverStatus: "waiting", dispatchAttempts: 0, excludedDriverIds: [],
      status: "ready_for_pickup",
      createdAt: now()
    };
    const ref = await db.collection("orders").add(order);
    if (payRef) await payRef.update({ orderId: ref.id });
    await yzDb.collection("deliveries").doc(ref.id).set({
      orderId: ref.id, members: [sellerId, buyerId], sellerId, buyerId, mode, status: "searching",
      items: order.items, itemsTotal, deliveryFee: q.deliveryFee, total, platformFee: YZ_PLATFORM_FEE,
      collectFromBuyer: order.collectFromBuyer, pickup, dropoff, encodedPolyline: q.encodedPolyline,
      durationMinutes: q.durationMinutes, distanceKm: q.distanceKm, etaPickupMin: q.etaPickupMin,
      arriveByMs: q.arriveByMs, vehicleIcon: q.vehicleIcon, driver: null, paid: mode === "buyer",
      cancelFee: YZ_CANCEL_FEE, searchStartedMs: Date.now(),
      createdAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    return res.json({ success: true, orderId: ref.id, deliveryFee: q.deliveryFee, total });
  } catch (e) {
    console.log("yz/orders error", e?.message || e);
    return res.status(400).json({ success: false, error: e.message || "Could not create the delivery." });
  }
});

// Cancel rules: searching = full refund. Buyer cancels after a driver accepted = K3 fee (K2 platform, K1 driver).
// Seller cancels (any time before pickup) = buyer gets everything back and nobody is punished.
app.post("/yz/cancel", async (req, res) => {
  const user = await yzUser(req, res); if (!user) return;
  try {
    const orderId = String((req.body && req.body.orderId) || "");
    const reasonIn = String((req.body && req.body.reason) || "").slice(0, 200);
    if (!orderId) return res.status(400).json({ success: false, error: "Missing orderId." });
    const ref = db.collection("orders").doc(orderId);
    const result = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists) return { code: 404, error: "Delivery not found." };
      const d = snap.data() || {};
      if (d.source !== "yapazed" || (d.yzSellerId !== user.uid && d.yzBuyerId !== user.uid)) return { code: 403, error: "Not your delivery." };
      if (!YZ_CANCELLABLE.includes(d.status)) return { code: 409, error: "The item is already picked up, so this delivery can no longer be cancelled." };
      const byBuyer = d.yzBuyerId === user.uid;
      const driverAccepted = ["accepted", "at_store"].includes(d.status);
      const prepaid = d.paymentMethod === "prepaid_held";
      const fee = byBuyer && driverAccepted && prepaid ? YZ_CANCEL_FEE : 0;
      const upd = { status: "cancelled", cancelledBy: "client", yzCancelledBy: byBuyer ? "buyer" : "seller",
        cancellationReason: reasonIn || (byBuyer ? "Cancelled by the buyer" : "Cancelled by the seller"), cancelledAt: now() };
      if (prepaid) upd.yzRefund = { amount: Math.max(0, d.total - fee), fee, platformShare: fee ? Math.round(fee * 2 / 3) : 0, driverShare: fee ? fee - Math.round(fee * 2 / 3) : 0, status: "due" };
      t.update(ref, upd);
      return { code: 200, fee, refund: upd.yzRefund || null, paymentId: d.paymentId || null };
    });
    if (result.code !== 200) return res.status(result.code).json({ success: false, error: result.error });
    if (result.paymentId) db.collection("yzPayments").doc(result.paymentId).update({ status: "refund_due", refund: result.refund }).catch(() => {});
    return res.json({ success: true, fee: result.fee });
  } catch (e) {
    return res.status(500).json({ success: false, error: "Could not cancel." });
  }
});

// "Try again" after no driver was found: same as a fresh confirm.
app.post("/yz/retry", async (req, res) => {
  const user = await yzUser(req, res); if (!user) return;
  try {
    const orderId = String((req.body && req.body.orderId) || "");
    const ref = db.collection("orders").doc(orderId);
    const snap = await ref.get();
    const o = snap.data() || {};
    if (!snap.exists || o.source !== "yapazed" || o.yzBuyerId !== user.uid) return res.status(403).json({ success: false, error: "Not your delivery." });
    if (o.driverStatus !== "no_driver_found") return res.status(409).json({ success: false, error: "This delivery is not waiting for a retry." });
    await ref.update({ driverId: null, driverSnapshot: admin.firestore.FieldValue.delete(), excludedDriverIds: [], dispatchAttempts: 0,
      status: "ready_for_pickup", driverStatus: "waiting", retriedAt: Date.now() });
    await yzDb.collection("deliveries").doc(orderId).set({ status: "searching", searchStartedMs: Date.now() }, { merge: true });
    return res.json({ success: true });
  } catch (e) { return res.status(500).json({ success: false, error: "Could not retry." }); }
});

// ---- mirror order status + driver position into YapaZed's Firestore ----
const YZ_STATUS = { pending: "searching", ready_for_pickup: "searching", accepted: "heading_to_seller", at_store: "at_seller",
  picked_up: "on_the_way", delivered: "delivered", completed: "completed", cancelled: "cancelled", cancelled_pending_refund: "cancelled" };
const yzTrackers = new Map(); // orderId -> { ref, handler, last }
const yzPickupRouted = new Set();
function yzStopTracker(orderId) {
  const t = yzTrackers.get(orderId);
  if (t) { t.ref.off("value", t.handler); yzTrackers.delete(orderId); }
}
function yzStartTracker(orderId, driverId) {
  const cur = yzTrackers.get(orderId);
  if (cur && cur.driverId === driverId) return;
  yzStopTracker(orderId);
  const ref = rtdb.ref(`driver_locations/${driverId}`);
  const tracker = { ref, driverId, last: 0 };
  tracker.handler = (snap) => {
    const loc = snap.val();
    if (!loc || !Array.isArray(loc.l) || Date.now() - tracker.last < 2500) return;
    tracker.last = Date.now();
    yzDb.collection("deliveries").doc(orderId).set({ driverLocation: { lat: Number(loc.l[0]), lng: Number(loc.l[1]), heading: Number(loc.heading ?? loc.h ?? 0) || 0 } }, { merge: true }).catch(() => {});
  };
  ref.on("value", tracker.handler);
  yzTrackers.set(orderId, tracker);
}
if (yzDb) {
  db.collection("orders").where("source", "==", "yapazed").onSnapshot((snap) => {
    snap.docChanges().forEach(async (ch) => {
      if (ch.type === "removed") return;
      const d = ch.doc.data() || {};
      const orderId = ch.doc.id;
      try {
        // Driver cancelled after accepting: the buyer keeps all their money, the driver takes the score hit
        // (recorded by /driver/cancel-trip) and the order goes back to searching for another driver.
        if (d.status === "cancelled" && d.cancelledBy === "driver" && d.yzReopenedFor !== d.cancelledAt) {
          await ch.doc.ref.update({ status: "ready_for_pickup", driverStatus: "waiting", driverId: null,
            driverSnapshot: admin.firestore.FieldValue.delete(), cancelledBy: admin.firestore.FieldValue.delete(),
            excludedDriverIds: admin.firestore.FieldValue.arrayUnion(...(d.driverId ? [String(d.driverId)] : [])),
            dispatchAttempts: 0, yzReopenedFor: d.cancelledAt || 1 });
          yzStopTracker(orderId); yzPickupRouted.delete(orderId);
          await yzDb.collection("deliveries").doc(orderId).set({ status: "searching", driver: null, driverLocation: null, pickupPolyline: null,
            searchStartedMs: Date.now(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
          return;
        }
        let st = YZ_STATUS[d.status] || String(d.status || "");
        if (st === "searching" && d.driverStatus === "no_driver_found") st = "no_driver";
        const update = { status: st, updatedAt: admin.firestore.FieldValue.serverTimestamp() };
        if (d.cancellationReason) update.cancellationReason = d.cancellationReason;
        if (d.yzCancelledBy) update.cancelledBy = d.yzCancelledBy;
        if (d.yzRefund) update.refund = d.yzRefund;
        if (d.driverId && d.driverSnapshot) {
          const s = d.driverSnapshot;
          update.driver = { id: String(d.driverId), name: s.firstName || "Your driver", photo: s.profilePicture || "", rating: Number(s.rating) || 0,
            plate: s.plateNumber || "", brand: s.brand || "", model: s.model || "", color: s.color || "", carImage: s.carImage || "",
            vehicleIcon: s.vehicleIcon || "", vehicleType: s.vehicleType || "" };
          update.vehicleIcon = s.vehicleIcon || "";
        }
        if (d.status === "delivered" || d.status === "completed") update.deliveredAt = admin.firestore.FieldValue.serverTimestamp();
        await yzDb.collection("deliveries").doc(orderId).set(update, { merge: true });
        if (d.driverId && ["accepted", "at_store", "picked_up"].includes(d.status)) yzStartTracker(orderId, String(d.driverId));
        // road from the driver to the item, once, so the buyer sees the vehicle coming
        if (d.driverId && d.status === "accepted" && !yzPickupRouted.has(orderId)) {
          yzPickupRouted.add(orderId);
          try {
            const loc = (await rtdb.ref(`driver_locations/${d.driverId}`).once("value")).val();
            if (loc && Array.isArray(loc.l)) {
              const r = await getRouteDataWithFallback(Number(loc.l[0]), Number(loc.l[1]), Number(d.pickupLat), Number(d.pickupLng));
              await yzDb.collection("deliveries").doc(orderId).set({ pickupPolyline: r.encodedPolyline || null, pickupEtaMin: Math.max(1, Math.round(r.durationMinutes || r.distanceKm * YZ_MIN_PER_KM)),
                pickupRouteMs: Date.now() }, { merge: true });
            }
          } catch (e) {}
        }
        if (["delivered", "completed", "cancelled", "cancelled_pending_refund"].includes(d.status)) { yzStopTracker(orderId); yzPickupRouted.delete(orderId); }
      } catch (e) { console.log("yz mirror error", e?.message || e); }
    });
  }, (e) => console.log("yz watcher error", e?.message || e));
}

/* ===== YAPAZED NOTIFICATIONS (start) ===== */
;(function (admin) {
  let app; try { app = admin.app("yapazed"); } catch (e) { return console.log("yz-notify off: bridge not configured"); }
  const db = app.firestore(), start = new Date(), err = (e) => console.log("yz-notify", e.message);
  const get = async (c, id) => (id ? (await db.collection(c).doc(id).get()).data() : null) || {};
  const name = async (id) => id === "admin" ? "YapaZed" : (await get("users", id)).name || "Someone";

  async function push(uid, type, tag, title, body, extra = {}) {
    const tokens = (await get("private", uid)).fcm || [];
    if (!tokens.length) return 0;
    const r = await app.messaging().sendEachForMulticast({ tokens,
      data: { type, tag: String(tag), title: String(title), body: String(body), ...extra },
      android: { priority: "high", ttl: type.startsWith("call") ? 45000 : 86400000 } });
    const dead = tokens.filter((t, i) => /not-registered|invalid-registration/.test(r.responses[i].error?.code || ""));
    if (dead.length) await db.collection("private").doc(uid).update({ fcm: admin.firestore.FieldValue.arrayRemove(...dead) });
    return r.successCount;
  }

  async function pushAdmins(type, tag, title, body) {
    const admins = await db.collection("admin").get();
    for (const a of admins.docs) await push(a.id, type, tag, title, body);
  }
  const ringKeys = (global.yzRingKeys = global.yzRingKeys || new Map());

  // listings and posts waiting for approval
  for (const coll of ["listings", "posts"]) {
    let first = true;
    db.collection(coll).where("status", "==", "pending").onSnapshot((s) => {
      const skip = first; first = false;
      s.docChanges().forEach(async (ch) => {
        if (skip || ch.type !== "added") return;
        try {
          const x = ch.doc.data();
          await pushAdmins("pending", "pending" + ch.doc.id, "Waiting for approval",
            `${await name(x.owner)} sent a ${coll === "listings" ? "listing: " + x.title : "post"}`);
        } catch (e) { err(e); }
      });
    }, err);
  }

  // messages
  const sent = new Map();
  db.collection("chats").where("lastAt", ">", start).onSnapshot((s) => s.docChanges().forEach(async (ch) => {
    try {
      if (ch.type === "removed") return;
      const c = ch.doc.data(), id = ch.doc.id, at = c.lastAt?.toMillis();
      if (!at || sent.get(id) === at) return;
      sent.set(id, at);
      const fromKey = c.lastBy, to = c.members.find((m) => m !== fromKey);
      if (!to) return;
      const who = await name(fromKey), l = c.listing ? await get("listings", c.listing) : {};
      const about = l.title ? `about ${l.owner === to ? "your " : ""}${l.title}` : "";
      if (to === "admin") {
        const report = String(c.last || "").startsWith("\u26a0 REPORT");
        if (report) { // automatic thank-you to the reporter, once per report
          const reply = db.batch(), FV = admin.firestore.FieldValue;
          reply.create(ch.doc.ref.collection("messages").doc("auto_" + at), { by: "admin", at: FV.serverTimestamp(),
            text: "Thank you for your report. YapaZed will look into it and may contact the seller. If we need more details, we will message you here. Please do not send the seller any money while we check." });
          reply.update(ch.doc.ref, { ["unread." + fromKey]: FV.increment(1) });
          await reply.commit().catch((e) => { if (e.code !== 6) err(e); });
        }
        return await pushAdmins("message", id, report ? "Seller report" : who, report ? `${who} reported a seller` : `${who} sent YapaZed a message`);
      }
      await push(to, "message", id, who, about ? `${who} messaged you ${about}` : `You have a message from ${who} in your inbox`);
      setTimeout(async () => { // one reminder if still unread after 2 hours
        const n = await get("chats", id);
        if (n.lastAt?.toMillis() === at && n.unread?.[to] > 0) push(to, "message", id, who, `You have a message from ${who} ${about || "in your inbox"}`).catch(err);
      }, 2 * 3600 * 1000);
    } catch (e) { err(e); }
  }), err);

  // calls and missed calls
  db.collection("calls").where("at", ">", start).onSnapshot((s) => s.docChanges().forEach(async (ch) => {
    try {
      const c = ch.doc.data(), id = ch.doc.id;
      if (ch.type === "added" && c.status === "ringing") {
        const key = require("crypto").randomUUID();
        ringKeys.set(id, key);
        setTimeout(() => ringKeys.delete(id), 60000);
        await push(c.to, "call", id, "Incoming YapaZed call", `${await name(c.from)} is calling you`, { ringKey: key });
      } else if (ch.type === "removed" || c.status === "accepted") await push(c.to, "call_end", id, "", "");
      else if (c.status === "missed") {
        await push(c.to, "call_end", id, "", "");
        await push(c.to, "missed", "missed" + id, "Missed call", `You missed a call from ${await name(c.from)}`);
      }
    } catch (e) { err(e); }
  }), err);

  // new listings and posts from people you follow (once per item)
  for (const coll of ["listings", "posts"]) {
    let first = true;
    db.collection(coll).where("status", "==", "approved").onSnapshot((s) => {
      const skip = first; first = false;
      s.docChanges().forEach(async (ch) => {
        if (skip || ch.type !== "added") return;
        try {
          await db.collection("yzNotified").doc(ch.doc.id).create({ at: new Date() }); // fails if already sent
          const x = ch.doc.data(), who = await name(x.owner);
          const f = await db.collection("follows").where("to", "==", x.owner).get();
          for (const d of f.docs) await push(d.data().from, coll, ch.doc.id,
            coll === "listings" ? "New listing" : "New post",
            coll === "listings" ? `${who} just listed ${x.title}` : `${who} shared a new post`);
        } catch (e) { if (e.code !== 6) err(e); }
      });
    }, err);
  }
  console.log("yz-notify ready");
})(admin);
/* ===== YAPAZED NOTIFICATIONS (end) ===== */

app.listen(
  PORT,
  () => {

    console.log(
      `Server running on port ${PORT}`
    );

    startStoreReminderSweep();
  }
);