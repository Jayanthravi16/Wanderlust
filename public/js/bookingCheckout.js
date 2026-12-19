(() => {
  function openDemoModal({
    orderId,
    amount,
    listingTitle = "WanderLust Stay",
    guestName = "",
    guestEmail = "",
    demoPayUrl,
    onSuccess,
    onDismiss,
    onError,
  }) {
    const existingDialog = document.getElementById("demo-checkout-dialog");
    if (existingDialog) existingDialog.remove();

    const dialog = document.createElement("dialog");
    dialog.id = "demo-checkout-dialog";
    dialog.className = "demo-checkout-dialog";
    dialog.setAttribute("aria-labelledby", "demo-checkout-title");

    const wrapper = document.createElement("div");
    wrapper.className = "demo-checkout-card";

    const header = document.createElement("div");
    header.className = "demo-checkout-header";

    const titleWrap = document.createElement("div");
    const badge = document.createElement("span");
    badge.className = "demo-checkout-badge";
    badge.textContent = "Demo Checkout";
    const heading = document.createElement("h3");
    heading.id = "demo-checkout-title";
    heading.className = "demo-checkout-title";
    heading.textContent = "Complete Payment";
    titleWrap.append(badge, heading);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "demo-checkout-close";
    closeBtn.setAttribute("aria-label", "Close payment modal");
    closeBtn.textContent = "×";
    header.append(titleWrap, closeBtn);

    const details = document.createElement("dl");
    details.className = "demo-checkout-details";
    const rows = [
      ["Stay", listingTitle],
      ["Guest", guestName ? `${guestName}${guestEmail ? ` (${guestEmail})` : ""}` : "Guest"],
      ["Order ID", orderId],
      ["Amount", `₹${Math.round(Number(amount) / 100).toLocaleString("en-IN")}`],
    ];
    for (const [label, value] of rows) {
      const row = document.createElement("div");
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = value;
      row.append(dt, dd);
      details.appendChild(row);
    }

    const statusMsg = document.createElement("p");
    statusMsg.className = "booking-date-error";
    statusMsg.hidden = true;

    const actions = document.createElement("div");
    actions.className = "demo-checkout-actions";

    const successBtn = document.createElement("button");
    successBtn.type = "button";
    successBtn.className = "listing-submit";
    successBtn.textContent = `Pay ₹${Math.round(Number(amount) / 100).toLocaleString("en-IN")}`;

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "booking-cal-clear";
    cancelBtn.textContent = "Cancel";

    actions.append(successBtn, cancelBtn);
    wrapper.append(header, details, statusMsg, actions);
    dialog.appendChild(wrapper);
    document.body.appendChild(dialog);

    let settled = false;
    function setBusy(isBusy) {
      successBtn.disabled = isBusy;
      cancelBtn.disabled = isBusy;
      closeBtn.disabled = isBusy;
    }

    async function submitDemoAction(action) {
      statusMsg.hidden = true;
      setBusy(true);
      try {
        const res = await fetch(demoPayUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ action }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          statusMsg.textContent = data.error || "Simulated payment failed.";
          statusMsg.hidden = false;
          if (res.status === 410 && onError) {
            settled = true;
            dialog.close();
            dialog.remove();
            onError(data.error || "Hold expired.");
          }
          return;
        }
        settled = true;
        dialog.close();
        dialog.remove();
        if (onSuccess) onSuccess(data);
      } catch {
        statusMsg.textContent = "Network error communicating with server.";
        statusMsg.hidden = false;
      } finally {
        setBusy(false);
      }
    }

    successBtn.addEventListener("click", () => submitDemoAction("success"));

    function dismiss() {
      dialog.close();
    }

    closeBtn.addEventListener("click", dismiss);
    cancelBtn.addEventListener("click", dismiss);
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (!settled && onDismiss) {
        onDismiss();
      }
    });

    dialog.showModal();
  }

  function openModal({
    paymentMode = "razorpay",
    keyId,
    orderId,
    amount,
    currency = "INR",
    listingTitle = "WanderLust Stay",
    guestName = "",
    guestEmail = "",
    verifyUrl,
    demoPayUrl,
    onSuccess,
    onDismiss,
    onError,
  }) {
    if (paymentMode === "demo") {
      openDemoModal({
        orderId,
        amount,
        listingTitle,
        guestName,
        guestEmail,
        demoPayUrl,
        onSuccess,
        onDismiss,
        onError,
      });
      return;
    }

    if (typeof window.Razorpay !== "function") {
      if (onError) onError("Razorpay Checkout script failed to load. Please refresh and try again.");
      return;
    }

    let paymentHandled = false;
    const options = {
      key: keyId,
      amount: Number(amount),
      currency,
      name: "WanderLust",
      description: listingTitle,
      order_id: orderId,
      prefill: {
        name: guestName,
        email: guestEmail,
      },
      theme: {
        color: "#fe424d",
      },
      modal: {
        ondismiss() {
          if (!paymentHandled && onDismiss) {
            onDismiss();
          }
        },
      },
      async handler(response) {
        paymentHandled = true;
        try {
          const verifyRes = await fetch(verifyUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            }),
          });
          const data = await verifyRes.json().catch(() => ({}));
          if (!verifyRes.ok) {
            if (onError) onError(data.error || "Payment signature verification failed.");
            return;
          }
          if (onSuccess) onSuccess(data);
        } catch {
          if (onError) onError("Network error while verifying payment. Check My bookings.");
        }
      },
    };

    const razorpayCheckout = new window.Razorpay(options);
    razorpayCheckout.on("payment.failed", (response) => {
      paymentHandled = true;
      const reason =
        response?.error?.description ||
        response?.error?.reason ||
        "Payment failed. Please try again.";
      if (onError) onError(reason);
    });
    razorpayCheckout.open();
  }

  window.WanderLustCheckout = { openModal };

  const payButton = document.getElementById("razorpay-pay-btn");
  const errorBox = document.getElementById("checkout-payment-error");
  const expiryBanner = document.getElementById("booking-expiry-banner");
  const expiryCountdown = document.getElementById("booking-expiry-countdown");
  const statusBadge = document.getElementById("booking-detail-status");
  const holdAdjective =
    expiryBanner?.dataset.holdAdjective || payButton?.dataset.holdAdjective || "10-minute";

  function markExpiredInUi() {
    if (payButton) {
      payButton.disabled = true;
      payButton.hidden = true;
    }
    const expiredMessage =
      `This ${holdAdjective} reservation hold expired before payment was completed. Please start a new booking.`;
    if (expiryBanner) {
      expiryBanner.classList.add("is-expired");
      expiryBanner.textContent = expiredMessage;
    } else if (errorBox) {
      errorBox.textContent = expiredMessage;
      errorBox.hidden = false;
    }
    if (statusBadge) {
      statusBadge.className = "booking-status booking-status-expired";
      statusBadge.textContent = "EXPIRED";
    }
  }

  if (expiryBanner && expiryBanner.dataset.expiresAt) {
    const expiresAtMs = Date.parse(expiryBanner.dataset.expiresAt);
    const updateCountdown = () => {
      const remainingMs = expiresAtMs - Date.now();
      if (remainingMs <= 0) {
        markExpiredInUi();
        return true;
      }
      if (expiryCountdown) {
        const totalSeconds = Math.ceil(remainingMs / 1000);
        const mins = Math.floor(totalSeconds / 60);
        const secs = totalSeconds % 60;
        expiryCountdown.textContent = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
      }
      return false;
    };

    if (!updateCountdown()) {
      const timerId = window.setInterval(() => {
        if (updateCountdown()) {
          window.clearInterval(timerId);
        }
      }, 1000);
    }
  }

  if (payButton) {
    payButton.addEventListener("click", () => {
      const expiresAtMs = payButton.dataset.expiresAt ? Date.parse(payButton.dataset.expiresAt) : null;
      if (expiresAtMs && Date.now() >= expiresAtMs) {
        markExpiredInUi();
        return;
      }
      if (errorBox) {
        errorBox.hidden = true;
        errorBox.textContent = "";
      }
      const bookingId = payButton.dataset.bookingId;
      openModal({
        paymentMode: payButton.dataset.paymentMode || "razorpay",
        keyId: payButton.dataset.keyId,
        orderId: payButton.dataset.orderId,
        amount: payButton.dataset.amount,
        currency: payButton.dataset.currency || "INR",
        listingTitle: payButton.dataset.listingTitle,
        guestName: payButton.dataset.guestName,
        guestEmail: payButton.dataset.guestEmail,
        verifyUrl: `/bookings/${bookingId}/verify`,
        demoPayUrl: `/bookings/${bookingId}/demo-pay`,
        onSuccess() {
          window.location.reload();
        },
        onDismiss() {
          if (errorBox) {
            errorBox.textContent = `Payment modal closed. Complete payment before the ${holdAdjective} hold expires.`;
            errorBox.hidden = false;
          }
        },
        onError(message) {
          if (errorBox) {
            errorBox.textContent = message;
            errorBox.hidden = false;
          }
        },
      });
    });
  }
})();
