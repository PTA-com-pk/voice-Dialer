const path = require("path");
const express = require("express");
const twilio = require("twilio");
require("dotenv").config();

const app = express();

const PORT = process.env.PORT || 3000;
const DEFAULT_IDENTITY = process.env.TWILIO_DEFAULT_CLIENT || "browser-user";

const AccessToken = twilio.jwt.AccessToken;
const VoiceGrant = AccessToken.VoiceGrant;
const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

const MAX_LOG_ITEMS = 200;
const smsHistory = [];
const callHistory = [];
let cachedCallerNumber = null;
async function resolveCallerId() {
  if (cachedCallerNumber) {
    return cachedCallerNumber;
  }

  const configured =
    process.env.TWILIO_CALLER_ID ||
    process.env.TWILIO_PHONE_NUMBER ||
    process.env.TWILIO_NUMBER;

  if (configured) {
    cachedCallerNumber = configured;
    return cachedCallerNumber;
  }

  const phoneSid = process.env.TWILIO_PHONE_SID;
  if (!phoneSid) {
    return undefined;
  }

  try {
    const number = await twilioClient
      .incomingPhoneNumbers(phoneSid)
      .fetch();

    cachedCallerNumber = number.phoneNumber;
    return cachedCallerNumber;
  } catch (error) {
    console.error("Unable to fetch phone number for SID", error.message);
    return undefined;
  }
}

function addLogEntry(list, entry) {
  list.push(entry);
  if (list.length > MAX_LOG_ITEMS) {
    list.shift();
  }
}

app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/token", (req, res) => {
  try {
    const identity = req.query.identity || DEFAULT_IDENTITY;

    const token = new AccessToken(
      process.env.TWILIO_ACCOUNT_SID,
      process.env.TWILIO_API_KEY,
      process.env.TWILIO_API_SECRET,
      { identity }
    );

    const voiceGrant = new VoiceGrant({
      outgoingApplicationSid: process.env.TWILIO_TWIML_APP_SID,
      incomingAllow: true,
    });

    token.addGrant(voiceGrant);

    res.json({ token: token.toJwt(), identity });
  } catch (error) {
    console.error("Failed to create token", error);
    res.status(500).json({ error: "Failed to create token" });
  }
});

app.post("/voice-handler", async (req, res) => {
  const twiml = new twilio.twiml.VoiceResponse();
  const to = req.body.To;
  const direction = req.body.Direction || (to ? "outbound" : "inbound");
  const callerId = (await resolveCallerId()) || DEFAULT_IDENTITY;
  const callEntry = {
    sid: req.body.CallSid || `call-${Date.now()}`,
    direction,
    from:
      req.body.From ||
      (direction === "outbound"
        ? callerId
        : "unknown"),
    to:
      to ||
      req.body.To ||
      `client:${DEFAULT_IDENTITY}`,
    status: req.body.CallStatus || (direction === "outbound" ? "initiated" : "ringing"),
    date: new Date().toISOString(),
  };

  if (to) {
    const dial = twiml.dial({
      callerId,
    });

    if (to.startsWith("client:")) {
      dial.client(to.replace("client:", ""));
    } else {
      dial.number(to);
    }
  } else {
    twiml.say("Connecting your call");
    twiml.dial().client(DEFAULT_IDENTITY);
  }

  addLogEntry(callHistory, callEntry);

  res.type("text/xml");
  res.send(twiml.toString());
});

app.post("/sms/send", async (req, res) => {
  const { to, body } = req.body;

  if (!to || !body) {
    return res.status(400).json({ error: "Destination and message are required" });
  }

  try {
    const fromNumber = await resolveCallerId();
    if (!fromNumber) {
      return res
        .status(500)
        .json({ error: "No Twilio number configured for sending messages" });
    }

    const message = await twilioClient.messages.create({
      body,
      from: fromNumber,
      to,
    });

    const entry = {
      sid: message.sid,
      direction: "outbound",
      to: message.to,
      from: message.from,
      body: message.body,
      date: new Date().toISOString(),
    };
    addLogEntry(smsHistory, entry);

    res.json(entry);
  } catch (error) {
    console.error("Failed to send SMS", error);
    res.status(500).json({ error: "Failed to send SMS" });
  }
});

app.post("/sms/incoming", (req, res) => {
  const { From, To, Body } = req.body;

  addLogEntry(smsHistory, {
    sid: req.body.MessageSid || `local-${Date.now()}`,
    direction: "inbound",
    to: To,
    from: From,
    body: Body,
    date: new Date().toISOString(),
  });

  const twiml = new twilio.twiml.MessagingResponse();
  res.type("text/xml");
  res.send(twiml.toString());
});

app.get("/sms/messages", (req, res) => {
  const limit = Number(req.query.limit) || 50;
  res.json(smsHistory.slice(-limit));
});

app.get("/calls/logs", (req, res) => {
  const limit = Number(req.query.limit) || 50;
  res.json(callHistory.slice(-limit));
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

