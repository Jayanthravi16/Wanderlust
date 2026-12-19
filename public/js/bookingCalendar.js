(() => {
  const form = document.getElementById("booking-form");
  if (!form) return;

  const checkInInput = document.getElementById("booking-check-in");
  const checkOutInput = document.getElementById("booking-check-out");
  const checkInTrigger = document.getElementById("booking-checkin-trigger");
  const checkOutTrigger = document.getElementById("booking-checkout-trigger");
  const checkInDisplay = document.getElementById("booking-checkin-display");
  const checkOutDisplay = document.getElementById("booking-checkout-display");
  const popover = document.getElementById("booking-calendar-popover");
  const monthTitle = document.getElementById("booking-calendar-month");
  const grid = document.getElementById("booking-calendar-grid");
  const prevBtn = document.getElementById("booking-cal-prev");
  const nextBtn = document.getElementById("booking-cal-next");
  const clearBtn = document.getElementById("booking-cal-clear");
  const doneBtn = document.getElementById("booking-cal-done");
  const hintEl = document.getElementById("booking-cal-hint");
  const dateError = document.getElementById("booking-date-error");
  const termsCheckbox = document.getElementById("booking-terms-accept");
  const termsError = document.getElementById("booking-terms-error");
  const paymentError = document.getElementById("booking-payment-error");
  const submitButton = form.querySelector('button[type="submit"]');

  const summaryBox = document.getElementById("booking-summary");
  const summaryDays = document.getElementById("booking-summary-days");
  const summaryRate = document.getElementById("booking-summary-rate");
  const summaryTotal = document.getElementById("booking-summary-total");

  const pricePerDay = Number(form.dataset.pricePerDay || 0);
  const serverMinDate = form.dataset.minDate || "";
  const razorpayKeyId = form.dataset.razorpayKeyId || "";
  const paymentMode = form.dataset.paymentMode || "razorpay";
  const listingId = form.querySelector('input[name="listingId"]')?.value || "";
  const listingTitle = form.dataset.listingTitle || "WanderLust Stay";
  const guestName = form.dataset.guestName || "";
  const guestEmail = form.dataset.guestEmail || "";
  const bookedRanges = (() => {
    try {
      return JSON.parse(form.dataset.bookedRanges || "[]");
    } catch {
      return [];
    }
  })();

  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];

  function toDateStr(year, monthIndex, day) {
    return `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  function parseDateStr(dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
  }

  function formatDisplayDate(dateStr) {
    if (!dateStr) return "Select date";
    const date = parseDateStr(dateStr);
    return date.toLocaleDateString("en-IN", {
      timeZone: "UTC",
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  }

  function getLocalTomorrowStr() {
    const now = new Date();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    return toDateStr(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate());
  }

  const localTomorrow = getLocalTomorrowStr();
  // Enforce the stricter of local tomorrow and server UTC tomorrow so
  // browser UI and backend validation agree across timezones.
  const minDateStr =
    serverMinDate && serverMinDate > localTomorrow ? serverMinDate : localTomorrow;
  const minDateUtc = parseDateStr(minDateStr);
  const minYear = minDateUtc.getUTCFullYear();
  const minMonth = minDateUtc.getUTCMonth();

  let viewYear = minYear;
  let viewMonth = minMonth;
  let selectedCheckIn = "";
  let selectedCheckOut = "";
  let hoveredDate = "";
  let activeField = "checkIn";
  let currentIdempotencyKey = "";

  function generateIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return `bk_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }

  function showPaymentMessage(message) {
    if (!paymentError) return;
    paymentError.textContent = message;
    paymentError.hidden = !message;
  }

  function isDateBooked(dateStr) {
    return bookedRanges.some((range) => dateStr >= range.start && dateStr <= range.end);
  }

  function hasBookedDateBetween(startStr, endStr) {
    return bookedRanges.some((range) => range.start <= endStr && range.end >= startStr);
  }

  function getFirstBookedDateAfter(startStr) {
    let earliest = null;
    for (const range of bookedRanges) {
      if (range.end >= startStr && range.start >= startStr) {
        if (!earliest || range.start < earliest) {
          earliest = range.start;
        }
      }
    }
    return earliest;
  }

  function calculateInclusiveDays(startStr, endStr) {
    const diff = parseDateStr(endStr) - parseDateStr(startStr);
    return Math.round(diff / MS_PER_DAY) + 1;
  }

  function updateSummary() {
    checkInInput.value = selectedCheckIn;
    checkOutInput.value = selectedCheckOut;
    checkInDisplay.textContent = formatDisplayDate(selectedCheckIn);
    checkOutDisplay.textContent = formatDisplayDate(selectedCheckOut);
    checkInTrigger.classList.toggle("has-value", Boolean(selectedCheckIn));
    checkOutTrigger.classList.toggle("has-value", Boolean(selectedCheckOut));

    if (selectedCheckIn && selectedCheckOut) {
      const days = calculateInclusiveDays(selectedCheckIn, selectedCheckOut);
      const grandTotal = days * pricePerDay;
      summaryDays.textContent = `${days} ${days === 1 ? "day" : "days"}`;
      summaryRate.textContent = `₹${pricePerDay.toLocaleString("en-IN")} × ${days} ${days === 1 ? "day" : "days"}`;
      summaryTotal.textContent = `₹${grandTotal.toLocaleString("en-IN")}`;
      summaryBox.hidden = false;
      dateError.hidden = true;
    } else {
      summaryBox.hidden = true;
    }
  }

  function updateTriggerActiveState() {
    const isOpen = !popover.hidden;
    checkInTrigger.classList.toggle("is-active", isOpen && activeField === "checkIn");
    checkOutTrigger.classList.toggle("is-active", isOpen && activeField === "checkOut");
    checkInTrigger.setAttribute("aria-expanded", String(isOpen && activeField === "checkIn"));
    checkOutTrigger.setAttribute("aria-expanded", String(isOpen && activeField === "checkOut"));

    if (activeField === "checkIn") {
      hintEl.textContent = "Select check-in date (starts 12:00 AM)";
    } else if (selectedCheckIn) {
      hintEl.textContent = "Select check-out date (checkout by 11:59 PM) — click same date for a 1-day stay";
    } else {
      hintEl.textContent = "Select check-in date first";
    }
  }

  function renderCalendar() {
    monthTitle.textContent = `${MONTH_NAMES[viewMonth]} ${viewYear}`;
    prevBtn.disabled = viewYear < minYear || (viewYear === minYear && viewMonth <= minMonth);

    const firstWeekday = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(viewYear, viewMonth + 1, 0)).getUTCDate();
    const maxCheckoutBlock =
      activeField === "checkOut" && selectedCheckIn
        ? getFirstBookedDateAfter(selectedCheckIn)
        : null;

    const previewEnd =
      selectedCheckIn && !selectedCheckOut && hoveredDate && hoveredDate >= selectedCheckIn
        ? hoveredDate
        : selectedCheckOut;

    grid.innerHTML = "";

    for (let i = 0; i < firstWeekday; i += 1) {
      const emptyCell = document.createElement("span");
      emptyCell.className = "booking-cal-empty";
      emptyCell.setAttribute("aria-hidden", "true");
      grid.appendChild(emptyCell);
    }

    for (let day = 1; day <= daysInMonth; day += 1) {
      const dateStr = toDateStr(viewYear, viewMonth, day);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "booking-cal-day";
      btn.textContent = String(day);
      btn.dataset.date = dateStr;

      const isPastOrToday = dateStr < minDateStr;
      const booked = isDateBooked(dateStr);
      const spansAcrossBooked =
        Boolean(maxCheckoutBlock) && dateStr >= maxCheckoutBlock;

      if (isPastOrToday) {
        btn.disabled = true;
        btn.classList.add("is-disabled");
        btn.title = "Only future dates can be booked";
      } else if (booked) {
        btn.disabled = true;
        btn.classList.add("is-booked");
        btn.title = "Already reserved";
      } else if (spansAcrossBooked) {
        btn.disabled = true;
        btn.classList.add("is-disabled");
        btn.title = "Range cannot span across already reserved dates";
      }

      const isStart = dateStr === selectedCheckIn;
      const isEnd = dateStr === selectedCheckOut;
      const inRange =
        Boolean(selectedCheckIn) &&
        Boolean(previewEnd) &&
        dateStr > selectedCheckIn &&
        dateStr < previewEnd &&
        !hasBookedDateBetween(selectedCheckIn, previewEnd);

      if (isStart || isEnd) {
        btn.classList.add("is-selected");
      } else if (inRange) {
        btn.classList.add("is-in-range");
      }

      btn.setAttribute("aria-label", formatDisplayDate(dateStr));
      btn.addEventListener("click", () => handleDayClick(dateStr));
      btn.addEventListener("mouseenter", () => {
        if (activeField === "checkOut" && selectedCheckIn && !selectedCheckOut) {
          hoveredDate = dateStr;
          updateRangeHoverClasses();
        }
      });

      grid.appendChild(btn);
    }

    updateTriggerActiveState();
  }

  function updateRangeHoverClasses() {
    const previewEnd =
      selectedCheckIn && !selectedCheckOut && hoveredDate && hoveredDate >= selectedCheckIn
        ? hoveredDate
        : selectedCheckOut;

    const validPreview =
      Boolean(previewEnd) && !hasBookedDateBetween(selectedCheckIn, previewEnd);

    grid.querySelectorAll(".booking-cal-day").forEach((btn) => {
      const dateStr = btn.dataset.date;
      if (!dateStr) return;
      const inPreview =
        validPreview && dateStr > selectedCheckIn && dateStr < previewEnd;
      const isHoverEnd = validPreview && dateStr === previewEnd && dateStr !== selectedCheckIn;
      btn.classList.toggle("is-in-range", inPreview);
      btn.classList.toggle("is-preview-end", isHoverEnd);
    });
  }

  function openCalendar(field) {
    activeField = field === "checkOut" && selectedCheckIn ? "checkOut" : "checkIn";
    if (activeField === "checkIn" && selectedCheckIn) {
      const d = parseDateStr(selectedCheckIn);
      viewYear = d.getUTCFullYear();
      viewMonth = d.getUTCMonth();
    } else if (activeField === "checkOut" && (selectedCheckOut || selectedCheckIn)) {
      const d = parseDateStr(selectedCheckOut || selectedCheckIn);
      viewYear = d.getUTCFullYear();
      viewMonth = d.getUTCMonth();
    }
    popover.hidden = false;
    renderCalendar();
  }

  function closeCalendar() {
    popover.hidden = true;
    hoveredDate = "";
    updateTriggerActiveState();
  }

  function handleDayClick(dateStr) {
    if (dateStr < minDateStr || isDateBooked(dateStr)) return;

    if (activeField === "checkIn" || !selectedCheckIn || dateStr < selectedCheckIn) {
      selectedCheckIn = dateStr;
      selectedCheckOut = "";
      hoveredDate = "";
      activeField = "checkOut";
      updateSummary();
      renderCalendar();
      return;
    }

    if (hasBookedDateBetween(selectedCheckIn, dateStr)) {
      selectedCheckIn = dateStr;
      selectedCheckOut = "";
      hoveredDate = "";
      activeField = "checkOut";
      updateSummary();
      renderCalendar();
      return;
    }

    selectedCheckOut = dateStr;
    hoveredDate = "";
    currentIdempotencyKey = generateIdempotencyKey();
    showPaymentMessage("");
    updateSummary();
    closeCalendar();
  }

  checkInTrigger.addEventListener("click", () => {
    if (!popover.hidden && activeField === "checkIn") {
      closeCalendar();
    } else {
      openCalendar("checkIn");
    }
  });

  checkOutTrigger.addEventListener("click", () => {
    if (!popover.hidden && activeField === "checkOut") {
      closeCalendar();
    } else {
      openCalendar("checkOut");
    }
  });

  prevBtn.addEventListener("click", () => {
    if (prevBtn.disabled) return;
    if (viewMonth === 0) {
      viewMonth = 11;
      viewYear -= 1;
    } else {
      viewMonth -= 1;
    }
    renderCalendar();
  });

  nextBtn.addEventListener("click", () => {
    if (viewMonth === 11) {
      viewMonth = 0;
      viewYear += 1;
    } else {
      viewMonth += 1;
    }
    renderCalendar();
  });

  clearBtn.addEventListener("click", () => {
    selectedCheckIn = "";
    selectedCheckOut = "";
    hoveredDate = "";
    activeField = "checkIn";
    currentIdempotencyKey = "";
    showPaymentMessage("");
    updateSummary();
    renderCalendar();
  });

  doneBtn.addEventListener("click", closeCalendar);

  document.addEventListener("click", (event) => {
    if (!popover.hidden && !form.contains(event.target)) {
      closeCalendar();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !popover.hidden) {
      closeCalendar();
    }
  });

  if (termsCheckbox && termsError) {
    termsCheckbox.addEventListener("change", () => {
      if (termsCheckbox.checked) {
        termsError.hidden = true;
      }
    });
  }

  form.addEventListener("submit", async (event) => {
    showPaymentMessage("");

    if (!selectedCheckIn || !selectedCheckOut) {
      event.preventDefault();
      event.stopPropagation();
      dateError.hidden = false;
      openCalendar(selectedCheckIn ? "checkOut" : "checkIn");
      return;
    }

    if (termsCheckbox && !termsCheckbox.checked) {
      event.preventDefault();
      event.stopPropagation();
      if (termsError) {
        termsError.hidden = false;
      }
      termsCheckbox.focus();
      return;
    }

    if (
      window.WanderLustCheckout &&
      (paymentMode === "demo" || (razorpayKeyId && typeof window.Razorpay === "function"))
    ) {
      event.preventDefault();
      event.stopPropagation();

      if (submitButton) {
        submitButton.disabled = true;
        submitButton.textContent = "Creating order...";
      }

      try {
        if (!currentIdempotencyKey) {
          currentIdempotencyKey = generateIdempotencyKey();
        }
        const orderRes = await fetch("/bookings", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "Idempotency-Key": currentIdempotencyKey,
          },
          body: JSON.stringify({
            listingId,
            checkIn: selectedCheckIn,
            checkOut: selectedCheckOut,
            acceptTerms: true,
          }),
        });

        const orderData = await orderRes.json().catch(() => ({}));
        if (!orderRes.ok) {
          showPaymentMessage(orderData.error || "Could not create Razorpay order.");
          return;
        }

        const bookingId = orderData.booking?._id;
        const orderId = orderData.order_id || orderData.orderId;
        if (!bookingId || !orderId) {
          showPaymentMessage("Missing Razorpay order details from server.");
          return;
        }

        window.WanderLustCheckout.openModal({
          paymentMode: orderData.paymentMode || paymentMode,
          keyId: orderData.keyId || razorpayKeyId,
          orderId,
          amount: orderData.amount,
          currency: orderData.currency || "INR",
          listingTitle,
          guestName,
          guestEmail,
          verifyUrl: `/bookings/${bookingId}/verify`,
          demoPayUrl: `/bookings/${bookingId}/demo-pay`,
          onSuccess() {
            window.location.href = `/bookings/${bookingId}`;
          },
          onDismiss() {
            const activeMode = orderData.paymentMode || paymentMode;
            showPaymentMessage(
              activeMode === "demo"
                ? "Payment cancelled. Complete payment within 1 minute to confirm these dates."
                : "Payment cancelled. Your 10-minute reservation hold is saved under My bookings so you can finish paying before the timer runs out.",
            );
          },
          onError(message) {
            showPaymentMessage(message);
          },
        });
      } catch {
        showPaymentMessage("Network error while contacting payment server. Please try again.");
      } finally {
        if (submitButton) {
          submitButton.disabled = false;
          submitButton.textContent = "Reserve & Pay";
        }
      }
    }
  });

  updateSummary();
})();
