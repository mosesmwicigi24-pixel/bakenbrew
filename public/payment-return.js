"use strict";

const parameters = new URLSearchParams(window.location.search);
const references = parameters.getAll("reference");
const reference = references.length === 1 && /^bb-[0-9a-f]{32}$/.test(references[0]) ? references[0] : null;
const title = document.getElementById("verification-title");
const explanation = document.getElementById("verification-message");
const order = document.getElementById("verification-order");
const retryButton = document.getElementById("retry-verification");
let checking = false;

function showResult(heading, message, { retry = false, orderCode } = {}) {
  title.textContent = heading;
  explanation.textContent = message;
  order.hidden = typeof orderCode !== "string" || !orderCode;
  order.textContent = order.hidden ? "" : `Pickup order ${orderCode}`;
  retryButton.hidden = !retry;
}

async function verifyPayment() {
  if (!reference || checking) return;
  checking = true;
  retryButton.disabled = true;
  showResult("Checking test payment…", "We’re checking the payment status for your pickup order.", {
    retry: !retryButton.hidden,
  });
  try {
    const response = await fetch(`/api/payments/paystack/${encodeURIComponent(reference)}/verify`, {
      method: "POST",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    const data = response.ok ? await response.json() : null;
    const checkout = data?.checkout;
    if (!checkout || checkout.reference !== reference) throw new Error("Verification unavailable");

    const { orderCode, status } = checkout;
    if (status === "succeeded") {
      showResult("Test payment confirmed", "Paystack verified the sandbox payment for your pickup order.", { orderCode });
    } else if (status === "initializing" || status === "pending") {
      showResult("Test payment pending", "The payment is still processing. Check again for an updated status.", { retry: true, orderCode });
    } else if (status === "needs_review") {
      showResult("Test payment needs review", "Verification is incomplete. Check again or share your pickup order code with the café.", { retry: true, orderCode });
    } else if (status === "failed") {
      showResult("Test payment unsuccessful", "Return to the café to see the pickup order and its payment status.", { orderCode });
    } else {
      throw new Error("Verification status unavailable");
    }
  } catch {
    showResult("Verification unavailable", "We couldn’t check the test payment. Try checking again.", { retry: true });
  } finally {
    checking = false;
    retryButton.disabled = false;
  }
}

retryButton.addEventListener("click", verifyPayment);
if (reference) void verifyPayment();
else showResult("Payment reference unavailable", "Open the return page from Paystack to check a test payment.");
