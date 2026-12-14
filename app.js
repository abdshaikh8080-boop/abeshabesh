(() => {
  "use strict";

  // =========================================================================
  // 1. CONSTANTS
  // =========================================================================
  const STORAGE_KEY = "skillswap:v1";
  const STARTING_CREDITS = 10;
  const MAX_ACTIVE_BOOKINGS = 3;
  const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const CATEGORIES = ["Programming", "Languages", "Music", "Design", "Academics", "Wellness"];
  const LEVELS = ["Beginner", "Intermediate", "Advanced"];

  // =========================================================================
  // 2. CLOCK
  // =========================================================================
  const systemClock = () => Date.now();

  // =========================================================================
  // 3. STORAGE
  // =========================================================================
  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function isValidStateShape(data) {
    return (
      data &&
      typeof data === "object" &&
      data.version === 1 &&
      Array.isArray(data.members) &&
      data.members.length > 0 &&
      Array.isArray(data.offers) &&
      Array.isArray(data.bookings) &&
      Array.isArray(data.ledger) &&
      typeof data.selectedMemberId === "string"
    );
  }

  function createStorageAdapter(key = STORAGE_KEY) {
    return {
      load(nowFn = systemClock) {
        try {
          const raw = window.localStorage.getItem(key);
          if (!raw) return this.reset(nowFn);
          const parsed = JSON.parse(raw);
          if (!isValidStateShape(parsed)) return this.reset(nowFn);
          return parsed;
        } catch (_err) {
          return this.reset(nowFn);
        }
      },
      save(state) {
        try {
          window.localStorage.setItem(key, JSON.stringify(state));
          return true;
        } catch (_err) {
          return false;
        }
      },
      reset(nowFn = systemClock) {
        const fresh = generateSeedState(nowFn);
        this.save(fresh);
        return fresh;
      }
    };
  }

  const defaultStorage = createStorageAdapter(STORAGE_KEY);

  // =========================================================================
  // 4. SELECTORS (Pure derived computations)
  // =========================================================================
  function getMemberById(state, memberId) {
    return state.members.find((m) => m.id === memberId) || null;
  }

  function getOfferById(state, offerId) {
    return state.offers.find((o) => o.id === offerId) || null;
  }

  function getMemberBalance(state, memberId) {
    return state.ledger
      .filter((entry) => entry.memberId === memberId)
      .reduce((sum, entry) => sum + entry.amount, STARTING_CREDITS);
  }

  function getSlotActiveBooking(state, slotId) {
    return (
      state.bookings.find(
        (b) => b.slotId === slotId && (b.status === "Booked" || b.status === "Completed")
      ) || null
    );
  }

  function getSlotStatus(state, slot, nowMs) {
    const taken = getSlotActiveBooking(state, slot.id);
    if (taken) return "Taken";
    if (slot.startTime <= nowMs) return "Past";
    return "Free";
  }

  function getOpenSlotCount(state, offer, nowMs) {
    return offer.slots.filter((s) => getSlotStatus(state, s, nowMs) === "Free").length;
  }

  function getOfferRatingStats(state, offer) {
    const bookingRatings = state.bookings
      .filter((b) => b.offerId === offer.id && b.rating !== null)
      .map((b) => b.rating);
    const allRatings = [...(offer.seedRatings || []), ...bookingRatings];
    if (allRatings.length === 0) {
      return { avg: null, count: 0 };
    }
    const sum = allRatings.reduce((a, b) => a + b, 0);
    return { avg: sum / allRatings.length, count: allRatings.length };
  }

  function getLearnerActiveBookings(state, learnerId) {
    return state.bookings.filter((b) => b.learnerId === learnerId && b.status === "Booked");
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDateTime(ms) {
    return new Date(ms).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function generateUniqueBookingId(state) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const existing = new Set(state.bookings.map((b) => b.id));
    for (let attempt = 0; attempt < 100; attempt++) {
      let suffix = "";
      for (let i = 0; i < 6; i++) {
        suffix += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      const id = "BK-" + suffix;
      if (!existing.has(id)) return id;
    }
    return "BK-" + Date.now().toString(36).toUpperCase().slice(-6);
  }

  function nextLedgerId(state) {
    return "led-" + (state.ledger.length + 1) + "-" + Math.random().toString(36).slice(2, 6);
  }

  // =========================================================================
  // 5. INVARIANTS
  // =========================================================================
  function assertInvariants(state) {
    // 1. Every member's balance == 10 + ledger sum & integer amounts
    for (const member of state.members) {
      const entries = state.ledger.filter((e) => e.memberId === member.id);
      for (const e of entries) {
        if (!Number.isInteger(e.amount)) {
          throw new Error("Non-integer ledger amount");
        }
      }
      const derived = STARTING_CREDITS + entries.reduce((s, e) => s + e.amount, 0);
      if (derived !== getMemberBalance(state, member.id)) {
        throw new Error("Balance mismatch for " + member.id);
      }
    }

    // 2. No slot has more than one Booked or Completed booking
    const slotCounts = new Map();
    for (const b of state.bookings) {
      if (b.status === "Booked" || b.status === "Completed") {
        const count = (slotCounts.get(b.slotId) || 0) + 1;
        if (count > 1) {
          throw new Error("Multiple active/completed bookings on slot " + b.slotId);
        }
        slotCounts.set(b.slotId, count);
      }
    }

    // 3. Booking IDs unique
    const bookingIds = new Set();
    for (const b of state.bookings) {
      if (bookingIds.has(b.id)) {
        throw new Error("Duplicate booking ID " + b.id);
      }
      bookingIds.add(b.id);
    }

    // 4. Ledger reconciliation per booking
    for (const b of state.bookings) {
      const bEntries = state.ledger.filter((e) => e.bookingId === b.id);
      const bookingEntries = bEntries.filter((e) => e.type === "booking");
      const refundEntries = bEntries.filter((e) => e.type === "refund");
      const earningEntries = bEntries.filter((e) => e.type === "earning");

      if (bookingEntries.length !== 1) {
        throw new Error("Booking " + b.id + " must have exactly one booking ledger entry");
      }
      if (bookingEntries[0].memberId !== b.learnerId || bookingEntries[0].amount !== -b.cost) {
        throw new Error("Booking " + b.id + " ledger entry mismatch");
      }

      if (b.status === "Booked") {
        if (refundEntries.length !== 0 || earningEntries.length !== 0) {
          throw new Error("Booked session " + b.id + " has unexpected refund/earning");
        }
      } else if (b.status === "Completed") {
        if (earningEntries.length !== 1 || earningEntries[0].memberId !== b.mentorId || earningEntries[0].amount !== b.cost) {
          throw new Error("Completed booking " + b.id + " must have exact mentor earning");
        }
        if (refundEntries.length !== 0) {
          throw new Error("Completed booking " + b.id + " cannot have refund");
        }
      } else if (b.status === "Cancelled") {
        if (refundEntries.length !== 1 || refundEntries[0].memberId !== b.learnerId || refundEntries[0].amount < 0) {
          throw new Error("Cancelled booking " + b.id + " must have one non-negative refund entry");
        }
        if (earningEntries.length !== 0) {
          throw new Error("Cancelled booking " + b.id + " cannot have earning");
        }
      }
    }
  }

  // =========================================================================
  // 6. SERVICES (Transactional)
  // =========================================================================
  function runTransaction(storage, nowFn, mutator) {
    const current = storage.load(nowFn);
    const next = deepClone(current);
    const result = mutator(next, nowFn());
    if (!result.ok) {
      return result;
    }
    try {
      assertInvariants(next);
    } catch (_err) {
      return { ok: false, error: "Internal consistency error, action cancelled" };
    }
    storage.save(next);
    return result;
  }

  function bookSlot({ learnerId, offerId, slotId }, storage = defaultStorage, nowFn = systemClock) {
    return runTransaction(storage, nowFn, (state, nowMs) => {
      const learner = getMemberById(state, learnerId);
      const offer = getOfferById(state, offerId);
      if (!learner || !offer) {
        return { ok: false, error: "Offer or member not found." };
      }
      const slot = offer.slots.find((s) => s.id === slotId);
      if (!slot) {
        return { ok: false, error: "Slot not found." };
      }

      // 1. Own offer
      if (offer.mentorId === learnerId) {
        return { ok: false, error: "You cannot book your own offer." };
      }

      // 2. Slot start in the past
      if (slot.startTime <= nowMs) {
        return { ok: false, error: "This slot is in the past." };
      }

      // 3. Slot taken
      if (getSlotActiveBooking(state, slot.id)) {
        return { ok: false, error: "This slot is no longer available." };
      }

      // 4. 3 active bookings
      const active = getLearnerActiveBookings(state, learnerId);
      if (active.length >= MAX_ACTIVE_BOOKINGS) {
        return { ok: false, error: "Booking limit reached: you can have at most 3 active bookings." };
      }

      // 5. Overlap
      const newStart = slot.startTime;
      const newEnd = newStart + offer.duration * 60000;
      for (const existing of active) {
        if (newStart < existing.endTime && existing.startTime < newEnd) {
          const existingOffer = getOfferById(state, existing.offerId);
          const skillName = existingOffer ? existingOffer.title : "another session";
          return {
            ok: false,
            error: `This overlaps with another session you have booked (${skillName}, ${formatDateTime(existing.startTime)}).`
          };
        }
      }

      // 6. Not enough credits
      const balance = getMemberBalance(state, learnerId);
      if (balance < offer.cost) {
        return {
          ok: false,
          error: `Not enough credits: you need ${offer.cost} but have ${balance}.`
        };
      }

      const bookingId = generateUniqueBookingId(state);
      const booking = {
        id: bookingId,
        offerId: offer.id,
        slotId: slot.id,
        learnerId,
        mentorId: offer.mentorId,
        startTime: newStart,
        endTime: newEnd,
        cost: offer.cost,
        status: "Booked",
        rating: null,
        createdAt: nowMs
      };
      state.bookings.push(booking);

      state.ledger.push({
        id: nextLedgerId(state),
        memberId: learnerId,
        type: "booking",
        amount: -offer.cost,
        bookingId,
        description: offer.title,
        timestamp: nowMs
      });

      const mentor = getMemberById(state, offer.mentorId);
      const newBalance = getMemberBalance(state, learnerId);
      return {
        ok: true,
        data: {
          booking,
          offerTitle: offer.title,
          mentorName: mentor ? mentor.name : "Mentor",
          newBalance
        }
      };
    });
  }

  function cancelBooking({ bookingId, actorId }, storage = defaultStorage, nowFn = systemClock) {
    return runTransaction(storage, nowFn, (state, nowMs) => {
      const booking = state.bookings.find((b) => b.id === bookingId);
      if (!booking) {
        return { ok: false, error: "Booking not found." };
      }
      if (booking.learnerId !== actorId) {
        return { ok: false, error: "Only the learner can cancel this booking." };
      }
      if (booking.status === "Completed") {
        return { ok: false, error: "A completed session cannot be cancelled." };
      }
      if (booking.status === "Cancelled") {
        return { ok: false, error: "This booking is already cancelled." };
      }
      if (booking.startTime <= nowMs) {
        return { ok: false, error: "This session has already started and can no longer be cancelled." };
      }

      const timeUntilStart = booking.startTime - nowMs;
      const refundAmount =
        timeUntilStart >= TWO_HOURS_MS ? booking.cost : Math.floor(booking.cost * 0.5);

      booking.status = "Cancelled";
      const offer = getOfferById(state, booking.offerId);
      state.ledger.push({
        id: nextLedgerId(state),
        memberId: booking.learnerId,
        type: "refund",
        amount: refundAmount,
        bookingId: booking.id,
        description: offer ? offer.title : "Skill session",
        timestamp: nowMs
      });

      return { ok: true, data: { booking, refundAmount } };
    });
  }

  function completeBooking({ bookingId, actorId }, storage = defaultStorage, nowFn = systemClock) {
    return runTransaction(storage, nowFn, (state, nowMs) => {
      const booking = state.bookings.find((b) => b.id === bookingId);
      if (!booking) {
        return { ok: false, error: "Booking not found." };
      }
      if (booking.mentorId !== actorId) {
        return { ok: false, error: "Only the offer's mentor can mark this session as completed." };
      }
      if (booking.status === "Cancelled") {
        return { ok: false, error: "A cancelled session cannot be completed." };
      }
      if (booking.status === "Completed") {
        return { ok: false, error: "This session is already completed." };
      }
      if (booking.startTime > nowMs) {
        return { ok: false, error: "You can only complete a session after it has started." };
      }

      booking.status = "Completed";
      const offer = getOfferById(state, booking.offerId);
      state.ledger.push({
        id: nextLedgerId(state),
        memberId: booking.mentorId,
        type: "earning",
        amount: booking.cost,
        bookingId: booking.id,
        description: offer ? offer.title : "Skill session",
        timestamp: nowMs
      });

      return { ok: true, data: { booking, earned: booking.cost } };
    });
  }

  function rateBooking({ bookingId, actorId, rating }, storage = defaultStorage, nowFn = systemClock) {
    return runTransaction(storage, nowFn, (state) => {
      const booking = state.bookings.find((b) => b.id === bookingId);
      if (!booking) {
        return { ok: false, error: "Booking not found." };
      }
      if (booking.learnerId !== actorId) {
        return { ok: false, error: "Only the learner can rate this session." };
      }
      if (booking.status !== "Completed") {
        return { ok: false, error: "You can only rate a completed session." };
      }
      if (booking.rating !== null) {
        return { ok: false, error: "You have already rated this session." };
      }
      const numRating = Number(rating);
      if (!Number.isInteger(numRating) || numRating < 1 || numRating > 5) {
        return { ok: false, error: "Rating must be an integer between 1 and 5." };
      }

      booking.rating = numRating;
      return { ok: true, data: { booking } };
    });
  }

  function createOffer(
    { mentorId, title, category, level, duration, cost, slotTimes },
    storage = defaultStorage,
    nowFn = systemClock
  ) {
    return runTransaction(storage, nowFn, (state, nowMs) => {
      const mentor = getMemberById(state, mentorId);
      if (!mentor) {
        return { ok: false, error: "Mentor not found." };
      }

      const trimmedTitle = typeof title === "string" ? title.trim() : "";
      if (trimmedTitle.length < 3 || trimmedTitle.length > 60) {
        return { ok: false, error: "Title must be between 3 and 60 characters." };
      }
      if (!CATEGORIES.includes(category)) {
        return { ok: false, error: "Please select a valid category." };
      }
      if (!LEVELS.includes(level)) {
        return { ok: false, error: "Please select a valid level." };
      }
      const dur = Number(duration);
      if (dur !== 30 && dur !== 60) {
        return { ok: false, error: "Duration must be 30 or 60 minutes." };
      }
      const c = Number(cost);
      if (!Number.isInteger(c) || c < 1 || c > 5) {
        return { ok: false, error: "Cost must be an integer between 1 and 5." };
      }
      if (!Array.isArray(slotTimes) || slotTimes.length === 0) {
        return { ok: false, error: "Please add at least one time slot." };
      }

      const parsedTimes = [];
      for (const rawTime of slotTimes) {
        const ms = typeof rawTime === "number" ? rawTime : Date.parse(rawTime);
        if (!Number.isFinite(ms) || ms <= nowMs) {
          return { ok: false, error: "Every slot must be a valid future date and time." };
        }
        parsedTimes.push(ms);
      }

      // Check duplicate or overlapping slots within the same offer
      parsedTimes.sort((a, b) => a - b);
      for (let i = 1; i < parsedTimes.length; i++) {
        const prevEnd = parsedTimes[i - 1] + dur * 60000;
        if (parsedTimes[i] < prevEnd) {
          return { ok: false, error: "Slots within the same offer cannot overlap or duplicate." };
        }
      }

      const offerId = "off-" + (state.offers.length + 1) + "-" + Math.random().toString(36).slice(2, 6);
      const slots = parsedTimes.map((startTime, idx) => ({
        id: `${offerId}-s${idx + 1}`,
        startTime
      }));

      const offer = {
        id: offerId,
        title: trimmedTitle,
        mentorId,
        category,
        level,
        duration: dur,
        cost: c,
        seedRatings: [],
        slots
      };
      state.offers.push(offer);

      return { ok: true, data: { offer } };
    });
  }

  // =========================================================================
  // 7. SEED DATA
  // =========================================================================
  function generateSeedState(nowFn = systemClock) {
    const now = nowFn();
    const members = [
      { id: "m1", name: "Aisha Khan" },
      { id: "m2", name: "Benny Patel" },
      { id: "m3", name: "Clara Chen" },
      { id: "m4", name: "Diego Morales" },
      { id: "m5", name: "Elena Novak" }
    ];

    const offers = [
      {
        id: "off-1",
        title: "JavaScript Async & Promises",
        mentorId: "m1",
        category: "Programming",
        level: "Intermediate",
        duration: 60,
        cost: 3,
        seedRatings: [5, 4],
        slots: [
          { id: "off-1-s1", startTime: now + 90 * 60000 }, // ~90m
          { id: "off-1-s2", startTime: now + 5 * HOUR_MS }, // ~5h
          { id: "off-1-s3", startTime: now + 1 * DAY_MS + 2 * HOUR_MS }
        ]
      },
      {
        id: "off-2",
        title: "Python Data Structures",
        mentorId: "m1",
        category: "Programming",
        level: "Beginner",
        duration: 30,
        cost: 1,
        seedRatings: [5],
        slots: [
          { id: "off-2-s1", startTime: now + 3 * HOUR_MS },
          { id: "off-2-s2", startTime: now + 2 * DAY_MS },
          { id: "off-2-s3", startTime: now + 3 * DAY_MS }
        ]
      },
      {
        id: "off-3",
        title: "System Design Fundamentals",
        mentorId: "m1",
        category: "Programming",
        level: "Advanced",
        duration: 60,
        cost: 5,
        seedRatings: [5, 5, 4],
        slots: [
          { id: "off-3-s1", startTime: now + 1 * DAY_MS + 4 * HOUR_MS },
          { id: "off-3-s2", startTime: now + 4 * DAY_MS },
          { id: "off-3-s3", startTime: now + 5 * DAY_MS }
        ]
      },
      {
        id: "off-4",
        title: "Conversational Spanish",
        mentorId: "m2",
        category: "Languages",
        level: "Beginner",
        duration: 30,
        cost: 2,
        seedRatings: [4, 4],
        slots: [
          { id: "off-4-s1", startTime: now + 5 * HOUR_MS + 15 * 60000 }, // overlaps off-1-s2
          { id: "off-4-s2", startTime: now + 2 * DAY_MS + 3 * HOUR_MS },
          { id: "off-4-s3", startTime: now + 4 * DAY_MS + 1 * HOUR_MS }
        ]
      },
      {
        id: "off-5",
        title: "Acoustic Guitar Fingerpicking",
        mentorId: "m2",
        category: "Music",
        level: "Intermediate",
        duration: 60,
        cost: 3,
        seedRatings: [5],
        slots: [
          { id: "off-5-s1", startTime: now - 2 * HOUR_MS }, // past booked slot
          { id: "off-5-s2", startTime: now + 3 * DAY_MS + 2 * HOUR_MS },
          { id: "off-5-s3", startTime: now + 6 * DAY_MS }
        ]
      },
      {
        id: "off-6",
        title: "Figma UI Prototyping",
        mentorId: "m2",
        category: "Design",
        level: "Beginner",
        duration: 60,
        cost: 4,
        seedRatings: [],
        slots: [
          { id: "off-6-s1", startTime: now + 1 * DAY_MS + 1 * HOUR_MS },
          { id: "off-6-s2", startTime: now + 2 * DAY_MS + 5 * HOUR_MS },
          { id: "off-6-s3", startTime: now + 5 * DAY_MS + 2 * HOUR_MS }
        ]
      },
      {
        id: "off-7",
        title: "Calculus II Integration Tricks",
        mentorId: "m3",
        category: "Academics",
        level: "Intermediate",
        duration: 60,
        cost: 3,
        seedRatings: [4, 5],
        slots: [
          { id: "off-7-s1", startTime: now + 1 * DAY_MS + 6 * HOUR_MS }, // fully booked offer
          { id: "off-7-s2", startTime: now + 2 * DAY_MS + 6 * HOUR_MS }
        ]
      },
      {
        id: "off-8",
        title: "Mindful Breathing & Focus",
        mentorId: "m3",
        category: "Wellness",
        level: "Beginner",
        duration: 30,
        cost: 1,
        seedRatings: [5, 5],
        slots: [
          { id: "off-8-s1", startTime: now + 6 * HOUR_MS },
          { id: "off-8-s2", startTime: now + 3 * DAY_MS + 4 * HOUR_MS },
          { id: "off-8-s3", startTime: now + 5 * DAY_MS + 3 * HOUR_MS }
        ]
      },
      {
        id: "off-9",
        title: "French Pronunciation Clinic",
        mentorId: "m3",
        category: "Languages",
        level: "Intermediate",
        duration: 30,
        cost: 2,
        seedRatings: [4],
        slots: [
          { id: "off-9-s1", startTime: now - 3 * HOUR_MS }, // past booked slot
          { id: "off-9-s2", startTime: now + 4 * DAY_MS + 3 * HOUR_MS },
          { id: "off-9-s3", startTime: now + 6 * DAY_MS + 2 * HOUR_MS }
        ]
      },
      {
        id: "off-10",
        title: "Music Theory & Chord Progressions",
        mentorId: "m4",
        category: "Music",
        level: "Beginner",
        duration: 60,
        cost: 2,
        seedRatings: [3, 4],
        slots: [
          { id: "off-10-s1", startTime: now + 8 * HOUR_MS },
          { id: "off-10-s2", startTime: now + 2 * DAY_MS + 1 * HOUR_MS },
          { id: "off-10-s3", startTime: now + 4 * DAY_MS + 5 * HOUR_MS }
        ]
      },
      {
        id: "off-11",
        title: "CSS Grid & Responsive Layouts",
        mentorId: "m4",
        category: "Design",
        level: "Intermediate",
        duration: 30,
        cost: 2,
        seedRatings: [5],
        slots: [
          { id: "off-11-s1", startTime: now - 5 * HOUR_MS }, // completed unrated
          { id: "off-11-s2", startTime: now + 1 * DAY_MS + 3 * HOUR_MS },
          { id: "off-11-s3", startTime: now + 3 * DAY_MS + 6 * HOUR_MS }
        ]
      },
      {
        id: "off-12",
        title: "Linear Algebra Intuition",
        mentorId: "m4",
        category: "Academics",
        level: "Advanced",
        duration: 60,
        cost: 4,
        seedRatings: [],
        slots: [
          { id: "off-12-s1", startTime: now + 2 * DAY_MS + 4 * HOUR_MS },
          { id: "off-12-s2", startTime: now + 5 * DAY_MS + 1 * HOUR_MS },
          { id: "off-12-s3", startTime: now + 6 * DAY_MS + 4 * HOUR_MS }
        ]
      },
      {
        id: "off-13",
        title: "Ergonomics & Desk Stretching",
        mentorId: "m5",
        category: "Wellness",
        level: "Beginner",
        duration: 30,
        cost: 1,
        seedRatings: [4, 5],
        slots: [
          { id: "off-13-s1", startTime: now + 4 * HOUR_MS },
          { id: "off-13-s2", startTime: now + 1 * DAY_MS + 5 * HOUR_MS },
          { id: "off-13-s3", startTime: now + 3 * DAY_MS + 1 * HOUR_MS }
        ]
      },
      {
        id: "off-14",
        title: "React State Management",
        mentorId: "m5",
        category: "Programming",
        level: "Advanced",
        duration: 60,
        cost: 5,
        seedRatings: [5, 4],
        slots: [
          { id: "off-14-s1", startTime: now + 2 * DAY_MS + 2 * HOUR_MS },
          { id: "off-14-s2", startTime: now + 4 * DAY_MS + 2 * HOUR_MS },
          { id: "off-14-s3", startTime: now + 6 * DAY_MS + 3 * HOUR_MS }
        ]
      }
    ];

    const bookings = [
      // Fully booked offer off-7
      {
        id: "BK-SEED01",
        offerId: "off-7",
        slotId: "off-7-s1",
        learnerId: "m1",
        mentorId: "m3",
        startTime: now + 1 * DAY_MS + 6 * HOUR_MS,
        endTime: now + 1 * DAY_MS + 7 * HOUR_MS,
        cost: 3,
        status: "Booked",
        rating: null,
        createdAt: now - 10 * HOUR_MS
      },
      {
        id: "BK-SEED02",
        offerId: "off-7",
        slotId: "off-7-s2",
        learnerId: "m2",
        mentorId: "m3",
        startTime: now + 2 * DAY_MS + 6 * HOUR_MS,
        endTime: now + 2 * DAY_MS + 7 * HOUR_MS,
        cost: 3,
        status: "Booked",
        rating: null,
        createdAt: now - 9 * HOUR_MS
      },
      // Two past Booked sessions (ready for Mark Completed)
      {
        id: "BK-SEED03",
        offerId: "off-5",
        slotId: "off-5-s1",
        learnerId: "m4",
        mentorId: "m2",
        startTime: now - 2 * HOUR_MS,
        endTime: now - 1 * HOUR_MS,
        cost: 3,
        status: "Booked",
        rating: null,
        createdAt: now - 12 * HOUR_MS
      },
      {
        id: "BK-SEED04",
        offerId: "off-9",
        slotId: "off-9-s1",
        learnerId: "m5",
        mentorId: "m3",
        startTime: now - 3 * HOUR_MS,
        endTime: now - 2.5 * HOUR_MS,
        cost: 2,
        status: "Booked",
        rating: null,
        createdAt: now - 14 * HOUR_MS
      },
      // One Completed, unrated session (ready for Rating)
      {
        id: "BK-SEED05",
        offerId: "off-11",
        slotId: "off-11-s1",
        learnerId: "m1",
        mentorId: "m4",
        startTime: now - 5 * HOUR_MS,
        endTime: now - 4.5 * HOUR_MS,
        cost: 2,
        status: "Completed",
        rating: null,
        createdAt: now - 20 * HOUR_MS
      }
    ];

    const ledger = [
      {
        id: "led-seed-1",
        memberId: "m1",
        type: "booking",
        amount: -3,
        bookingId: "BK-SEED01",
        description: "Calculus II Integration Tricks",
        timestamp: now - 10 * HOUR_MS
      },
      {
        id: "led-seed-2",
        memberId: "m2",
        type: "booking",
        amount: -3,
        bookingId: "BK-SEED02",
        description: "Calculus II Integration Tricks",
        timestamp: now - 9 * HOUR_MS
      },
      {
        id: "led-seed-3",
        memberId: "m4",
        type: "booking",
        amount: -3,
        bookingId: "BK-SEED03",
        description: "Acoustic Guitar Fingerpicking",
        timestamp: now - 12 * HOUR_MS
      },
      {
        id: "led-seed-4",
        memberId: "m5",
        type: "booking",
        amount: -2,
        bookingId: "BK-SEED04",
        description: "French Pronunciation Clinic",
        timestamp: now - 14 * HOUR_MS
      },
      {
        id: "led-seed-5",
        memberId: "m1",
        type: "booking",
        amount: -2,
        bookingId: "BK-SEED05",
        description: "CSS Grid & Responsive Layouts",
        timestamp: now - 20 * HOUR_MS
      },
      {
        id: "led-seed-6",
        memberId: "m4",
        type: "earning",
        amount: 2,
        bookingId: "BK-SEED05",
        description: "CSS Grid & Responsive Layouts",
        timestamp: now - 4 * HOUR_MS
      }
    ];

    const state = {
      version: 1,
      selectedMemberId: "m1",
      members,
      offers,
      bookings,
      ledger
    };

    assertInvariants(state);
    return state;
  }

  // =========================================================================
  // 8. UI RENDERERS
  // =========================================================================
  let activeTab = "marketplace";
  let lastFocusedEl = null;

  function showToast(message, type = "info") {
    const region = document.getElementById("toast-region");
    const toast = document.createElement("div");
    toast.className = `toast ${type === "success" ? "toast-success" : type === "error" ? "toast-error" : ""}`;
    toast.textContent = message;
    region.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 4500);
  }

  function renderHeader(state) {
    const switcher = document.getElementById("member-switcher");
    switcher.innerHTML = state.members
      .map(
        (m) =>
          `<option value="${escapeHtml(m.id)}" ${m.id === state.selectedMemberId ? "selected" : ""}>${escapeHtml(m.name)}</option>`
      )
      .join("");

    const balEl = document.getElementById("header-balance");
    if (balEl) {
      balEl.textContent = String(getMemberBalance(state, state.selectedMemberId));
    }
    const clockEl = document.getElementById("demo-clock");
    if (clockEl) {
      clockEl.textContent = `Demo time: now = ${formatDateTime(systemClock())}`;
    }
  }

  function renderMarketplace(state) {
    const nowMs = systemClock();
    const query = document.getElementById("filter-query").value.trim().toLowerCase();
    const category = document.getElementById("filter-category").value;
    const level = document.getElementById("filter-level").value;
    const sort = document.getElementById("filter-sort").value;

    let filtered = state.offers.filter((offer) => {
      const mentor = getMemberById(state, offer.mentorId);
      const mentorName = mentor ? mentor.name.toLowerCase() : "";
      const matchesQuery =
        !query || offer.title.toLowerCase().includes(query) || mentorName.includes(query);
      const matchesCat = !category || offer.category === category;
      const matchesLvl = !level || offer.level === level;
      return matchesQuery && matchesCat && matchesLvl;
    });

    filtered.sort((a, b) => {
      if (sort === "cost-asc") {
        return a.cost - b.cost || a.title.localeCompare(b.title);
      }
      if (sort === "cost-desc") {
        return b.cost - a.cost || a.title.localeCompare(b.title);
      }
      // rating-desc: unrated sorts last, stable tie-break by title
      const rA = getOfferRatingStats(state, a).avg;
      const rB = getOfferRatingStats(state, b).avg;
      if (rA === null && rB === null) return a.title.localeCompare(b.title);
      if (rA === null) return 1;
      if (rB === null) return -1;
      return rB - rA || a.title.localeCompare(b.title);
    });

    const grid = document.getElementById("marketplace-grid");
    if (filtered.length === 0) {
      grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">No offers match your filters. Try clearing filters.</div>`;
      return;
    }

    grid.innerHTML = filtered
      .map((offer) => {
        const mentor = getMemberById(state, offer.mentorId);
        const openCount = getOpenSlotCount(state, offer, nowMs);
        const rating = getOfferRatingStats(state, offer);
        const isOwn = offer.mentorId === state.selectedMemberId;
        const isFull = openCount === 0;
        const ratingText =
          rating.avg === null
            ? "No ratings yet"
            : `★ ${rating.avg.toFixed(1)} (${rating.count})`;

        let actionBtn = `<button type="button" class="btn btn-primary btn-sm" data-action="open-slot-picker" data-offer-id="${escapeHtml(offer.id)}">View Slots</button>`;
        if (isOwn) {
          actionBtn = `<button type="button" class="btn btn-secondary btn-sm" disabled>Your offer</button>`;
        } else if (isFull) {
          actionBtn = `<button type="button" class="btn btn-secondary btn-sm" disabled>Fully Booked</button>`;
        }

        return `
          <article class="card offer-card">
            <div>
              <div class="offer-card-top">
                <h3 class="offer-title">${escapeHtml(offer.title)}</h3>
                ${isFull && !isOwn ? '<span class="badge badge-full">Fully Booked</span>' : ""}
              </div>
              <p class="offer-meta">Mentor: <strong>${escapeHtml(mentor ? mentor.name : "Unknown")}</strong></p>
              <p class="offer-meta">${ratingText} &bull; ${openCount} open slot${openCount === 1 ? "" : "s"}</p>
              <div class="offer-tags">
                <span class="badge">${escapeHtml(offer.category)}</span>
                <span class="badge">${escapeHtml(offer.level)}</span>
                <span class="badge">${offer.duration} min</span>
              </div>
            </div>
            <div class="offer-card-footer">
              <span class="offer-cost">${offer.cost} credit${offer.cost === 1 ? "" : "s"}</span>
              ${actionBtn}
            </div>
          </article>
        `;
      })
      .join("");
  }

  function renderWallet(state) {
    const memberId = state.selectedMemberId;
    const entries = state.ledger
      .filter((e) => e.memberId === memberId)
      .slice()
      .sort((a, b) => a.timestamp - b.timestamp);

    const ledgerTotal = entries.reduce((s, e) => s + e.amount, 0);
    const balance = STARTING_CREDITS + ledgerTotal;

    document.getElementById("wallet-summary").innerHTML = `
      <div>
        <div><strong>Current Balance:</strong> ${balance} credits</div>
        <div class="offer-meta">Reconciliation: ${STARTING_CREDITS} + (${ledgerTotal}) = ${balance}</div>
      </div>
      <span class="badge">Starting credits: ${STARTING_CREDITS}</span>
    `;

    const container = document.getElementById("wallet-ledger");
    if (entries.length === 0) {
      container.innerHTML = `<div class="empty-state">No ledger entries yet. Book a session or teach a skill to see activity.</div>`;
      return;
    }

    // Compute running balance chronologically, then display newest first
    let running = STARTING_CREDITS;
    const withRunning = entries.map((e) => {
      running += e.amount;
      return { ...e, runningBalance: running };
    });
    withRunning.reverse();

    container.innerHTML = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Date / Time</th>
              <th>Type</th>
              <th>Skill</th>
              <th>Booking ID</th>
              <th>Amount</th>
              <th>Running Balance</th>
            </tr>
          </thead>
          <tbody>
            ${withRunning
        .map((e) => {
          const sign = e.amount > 0 ? "+" : "";
          const cls = e.amount > 0 ? "amount-pos" : e.amount < 0 ? "amount-neg" : "";
          return `
                  <tr>
                    <td>${escapeHtml(formatDateTime(e.timestamp))}</td>
                    <td>${escapeHtml(e.type)}</td>
                    <td>${escapeHtml(e.description)}</td>
                    <td><code>${escapeHtml(e.bookingId)}</code></td>
                    <td class="${cls}">${sign}${e.amount}</td>
                    <td>${e.runningBalance}</td>
                  </tr>
                `;
        })
        .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderSessions(state) {
    const memberId = state.selectedMemberId;
    const bookings = state.bookings
      .filter((b) => b.learnerId === memberId)
      .slice()
      .sort((a, b) => a.startTime - b.startTime);

    const container = document.getElementById("sessions-list");
    if (bookings.length === 0) {
      container.innerHTML = `<div class="empty-state">You have not booked any sessions yet. Visit the Marketplace to book one!</div>`;
      return;
    }

    container.innerHTML = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Booking ID</th>
              <th>Skill</th>
              <th>Mentor</th>
              <th>Start Time</th>
              <th>Credits</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${bookings
        .map((b) => {
          const offer = getOfferById(state, b.offerId);
          const mentor = getMemberById(state, b.mentorId);
          const badgeCls =
            b.status === "Booked"
              ? "badge-booked"
              : b.status === "Completed"
                ? "badge-completed"
                : "badge-cancelled";

          let actionHtml = "—";
          if (b.status === "Booked") {
            actionHtml = `<button type="button" class="btn btn-danger btn-sm" data-action="confirm-cancel" data-booking-id="${escapeHtml(b.id)}">Cancel</button>`;
          } else if (b.status === "Completed") {
            if (b.rating !== null) {
              actionHtml = `<span class="badge">Rated ★ ${b.rating}/5</span>`;
            } else {
              actionHtml = `
                      <div class="rate-inline">
                        <label for="rate-${escapeHtml(b.id)}" class="sr-only">Rate session</label>
                        <select id="rate-${escapeHtml(b.id)}" class="rate-select">
                          <option value="5">5 ★</option>
                          <option value="4">4 ★</option>
                          <option value="3">3 ★</option>
                          <option value="2">2 ★</option>
                          <option value="1">1 ★</option>
                        </select>
                        <button type="button" class="btn btn-primary btn-sm" data-action="rate-booking" data-booking-id="${escapeHtml(b.id)}">Rate</button>
                      </div>
                    `;
            }
          }

          return `
                  <tr>
                    <td><code>${escapeHtml(b.id)}</code></td>
                    <td>${escapeHtml(offer ? offer.title : "Skill")}</td>
                    <td>${escapeHtml(mentor ? mentor.name : "Mentor")}</td>
                    <td>${escapeHtml(formatDateTime(b.startTime))}</td>
                    <td>${b.cost}</td>
                    <td><span class="badge ${badgeCls}">${escapeHtml(b.status)}</span></td>
                    <td>${actionHtml}</td>
                  </tr>
                `;
        })
        .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderMentorDesk(state) {
    const mentorId = state.selectedMemberId;
    const nowMs = systemClock();
    const myOffers = state.offers.filter((o) => o.mentorId === mentorId);

    const offersList = document.getElementById("mentor-offers-list");
    if (myOffers.length === 0) {
      offersList.innerHTML = `<div class="empty-state">You have not created any offers yet.</div>`;
    } else {
      offersList.innerHTML = myOffers
        .map((o) => {
          const open = getOpenSlotCount(state, o, nowMs);
          return `
            <div class="card">
              <strong>${escapeHtml(o.title)}</strong>
              <div class="offer-meta">${escapeHtml(o.category)} &bull; ${escapeHtml(o.level)} &bull; ${o.duration}m &bull; ${o.cost} cr &bull; ${open}/${o.slots.length} open slots</div>
            </div>
          `;
        })
        .join("");
    }

    const myBookings = state.bookings
      .filter((b) => b.mentorId === mentorId)
      .slice()
      .sort((a, b) => a.startTime - b.startTime);

    const bookingsList = document.getElementById("mentor-bookings-list");
    if (myBookings.length === 0) {
      bookingsList.innerHTML = `<div class="empty-state">No bookings on your offers yet.</div>`;
    } else {
      bookingsList.innerHTML = `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Learner</th>
                <th>Booking ID</th>
                <th>Skill</th>
                <th>Time</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${myBookings
          .map((b) => {
            const learner = getMemberById(state, b.learnerId);
            const offer = getOfferById(state, b.offerId);
            const badgeCls =
              b.status === "Booked"
                ? "badge-booked"
                : b.status === "Completed"
                  ? "badge-completed"
                  : "badge-cancelled";
            const canComplete = b.status === "Booked";
            return `
                    <tr>
                      <td>${escapeHtml(learner ? learner.name : "Learner")}</td>
                      <td><code>${escapeHtml(b.id)}</code></td>
                      <td>${escapeHtml(offer ? offer.title : "Skill")}</td>
                      <td>${escapeHtml(formatDateTime(b.startTime))}</td>
                      <td><span class="badge ${badgeCls}">${escapeHtml(b.status)}</span></td>
                      <td>
                        ${canComplete
                ? `<button type="button" class="btn btn-primary btn-sm" data-action="complete-booking" data-booking-id="${escapeHtml(b.id)}">Mark Completed</button>`
                : "—"
              }
                      </td>
                    </tr>
                  `;
          })
          .join("")}
            </tbody>
          </table>
        </div>
      `;
    }
  }

  function renderAll() {
    const state = defaultStorage.load(systemClock);
    renderHeader(state);
    renderMarketplace(state);
    renderWallet(state);
    renderSessions(state);
    renderMentorDesk(state);
  }

  // Modal helpers with focus trap & Escape
  function openModal(title, bodyHtml, footerHtml) {
    lastFocusedEl = document.activeElement;
    document.getElementById("modal-title").textContent = title;
    document.getElementById("modal-body").innerHTML = bodyHtml;
    document.getElementById("modal-footer").innerHTML = footerHtml;
    const backdrop = document.getElementById("modal-backdrop");
    backdrop.hidden = false;
    const closeBtn = backdrop.querySelector('[data-action="close-modal"]');
    if (closeBtn) closeBtn.focus();
  }

  function closeModal() {
    const backdrop = document.getElementById("modal-backdrop");
    if (backdrop.hidden) return;
    backdrop.hidden = true;
    if (lastFocusedEl && typeof lastFocusedEl.focus === "function") {
      lastFocusedEl.focus();
    }
  }

  function openSlotPicker(offerId) {
    const state = defaultStorage.load(systemClock);
    const offer = getOfferById(state, offerId);
    if (!offer) return;
    const mentor = getMemberById(state, offer.mentorId);
    const nowMs = systemClock();

    const slotsHtml = offer.slots
      .slice()
      .sort((a, b) => a.startTime - b.startTime)
      .map((slot) => {
        const status = getSlotStatus(state, slot, nowMs);
        const badgeCls =
          status === "Free" ? "badge-completed" : status === "Taken" ? "badge-booked" : "badge-cancelled";
        const bookBtn =
          status === "Free"
            ? `<button type="button" class="btn btn-primary btn-sm" data-action="book-slot" data-offer-id="${escapeHtml(offer.id)}" data-slot-id="${escapeHtml(slot.id)}">Book (${offer.cost} cr)</button>`
            : `<button type="button" class="btn btn-secondary btn-sm" disabled>${status}</button>`;
        return `
          <div class="slot-item">
            <div>
              <div><strong>${escapeHtml(formatDateTime(slot.startTime))}</strong></div>
              <span class="badge ${badgeCls}">${status}</span>
            </div>
            ${bookBtn}
          </div>
        `;
      })
      .join("");

    openModal(
      offer.title,
      `<p class="offer-meta">Mentor: <strong>${escapeHtml(mentor ? mentor.name : "")}</strong> &bull; ${offer.duration} min &bull; ${offer.cost} credit${offer.cost === 1 ? "" : "s"}</p>
       <div class="slot-list">${slotsHtml}</div>`,
      `<button type="button" class="btn btn-secondary" data-action="close-modal">Close</button>`
    );
  }

  function addSlotInputRow() {
    const list = document.getElementById("offer-slots-inputs");
    const row = document.createElement("div");
    row.className = "slot-input-row";
    row.innerHTML = `
      <input type="datetime-local" class="offer-slot-datetime" required aria-label="Slot date and time" />
      <button type="button" class="btn btn-secondary btn-sm" data-action="remove-slot-input" aria-label="Remove slot">&times;</button>
    `;
    list.appendChild(row);
  }

  // =========================================================================
  // 9. EVENT HANDLERS
  // =========================================================================
  function initEventHandlers() {
    // Tab switching & delegated clicks
    document.addEventListener("click", (e) => {
      const target = e.target.closest("[data-action]");
      if (!target) return;
      const action = target.dataset.action;

      if (action === "switch-tab") {
        activeTab = target.dataset.tab;
        document.querySelectorAll(".nav-btn").forEach((btn) => {
          const isMatch = btn.dataset.tab === activeTab;
          btn.classList.toggle("active", isMatch);
          if (isMatch) btn.setAttribute("aria-current", "page");
          else btn.removeAttribute("aria-current");
        });
        document.querySelectorAll(".tab-panel").forEach((panel) => {
          const isMatch = panel.id === `tab-${activeTab}`;
          panel.hidden = !isMatch;
          panel.classList.toggle("active", isMatch);
        });
      } else if (action === "clear-filters") {
        document.getElementById("filter-query").value = "";
        document.getElementById("filter-category").value = "";
        document.getElementById("filter-level").value = "";
        document.getElementById("filter-sort").value = "rating-desc";
        renderAll();
      } else if (action === "open-slot-picker") {
        openSlotPicker(target.dataset.offerId);
      } else if (action === "close-modal") {
        closeModal();
      } else if (action === "book-slot") {
        target.disabled = true;
        const state = defaultStorage.load(systemClock);
        const res = bookSlot({
          learnerId: state.selectedMemberId,
          offerId: target.dataset.offerId,
          slotId: target.dataset.slotId
        });
        if (res.ok) {
          closeModal();
          const { booking, offerTitle, mentorName, newBalance } = res.data;
          showToast(
            `Booked ${booking.id}: ${offerTitle} with ${mentorName} at ${formatDateTime(booking.startTime)}. New balance: ${newBalance} cr.`,
            "success"
          );
          renderAll();
        } else {
          target.disabled = false;
          showToast(res.error, "error");
        }
      } else if (action === "confirm-cancel") {
        const state = defaultStorage.load(systemClock);
        const booking = state.bookings.find((b) => b.id === target.dataset.bookingId);
        if (!booking) return;
        const nowMs = systemClock();
        let refundMsg = "";
        if (booking.startTime <= nowMs) {
          refundMsg = "This session has already started and can no longer be cancelled.";
        } else if (booking.startTime - nowMs >= TWO_HOURS_MS) {
          refundMsg = `Cancelling now (≥ 2 hours before start) will refund all ${booking.cost} credit(s).`;
        } else {
          const half = Math.floor(booking.cost * 0.5);
          refundMsg =
            half === 0
              ? "Cancelling inside 2 hours: no refund applies (0 credits refunded)."
              : `Cancelling inside 2 hours will refund ${half} credit(s).`;
        }
        openModal(
          "Confirm Cancellation",
          `<p>Cancel booking <code>${escapeHtml(booking.id)}</code>?</p><p>${escapeHtml(refundMsg)}</p>`,
          `<button type="button" class="btn btn-secondary" data-action="close-modal">Keep Booking</button>
           <button type="button" class="btn btn-danger" data-action="execute-cancel" data-booking-id="${escapeHtml(booking.id)}">Confirm Cancel</button>`
        );
      } else if (action === "execute-cancel") {
        target.disabled = true;
        const state = defaultStorage.load(systemClock);
        const res = cancelBooking({
          bookingId: target.dataset.bookingId,
          actorId: state.selectedMemberId
        });
        closeModal();
        if (res.ok) {
          const { refundAmount } = res.data;
          const msg =
            refundAmount === 0
              ? "Booking cancelled. No refund applies (0 credits)."
              : `Booking cancelled. ${refundAmount} credit(s) refunded.`;
          showToast(msg, "success");
          renderAll();
        } else {
          showToast(res.error, "error");
        }
      } else if (action === "rate-booking") {
        target.disabled = true;
        const bookingId = target.dataset.bookingId;
        const selectEl = document.getElementById(`rate-${bookingId}`);
        const rating = selectEl ? Number(selectEl.value) : 5;
        const state = defaultStorage.load(systemClock);
        const res = rateBooking({ bookingId, actorId: state.selectedMemberId, rating });
        if (res.ok) {
          showToast(`Rated ${rating}/5 stars. Thank you!`, "success");
          renderAll();
        } else {
          target.disabled = false;
          showToast(res.error, "error");
        }
      } else if (action === "complete-booking") {
        target.disabled = true;
        const state = defaultStorage.load(systemClock);
        const res = completeBooking({
          bookingId: target.dataset.bookingId,
          actorId: state.selectedMemberId
        });
        if (res.ok) {
          showToast(`Session marked completed. You earned ${res.data.earned} credit(s)!`, "success");
          renderAll();
        } else {
          target.disabled = false;
          showToast(res.error, "error");
        }
      } else if (action === "add-slot-input") {
        addSlotInputRow();
      } else if (action === "remove-slot-input") {
        const list = document.getElementById("offer-slots-inputs");
        if (list.children.length > 1) {
          target.closest(".slot-input-row").remove();
        } else {
          showToast("At least one slot input is required.", "error");
        }
      } else if (action === "open-reset") {
        openModal(
          "Reset Demo Data",
          "<p>This will erase all your bookings, offers, and ledger entries and restore fresh seed data. Continue?</p>",
          `<button type="button" class="btn btn-secondary" data-action="close-modal">Cancel</button>
           <button type="button" class="btn btn-danger" data-action="execute-reset">Reset Demo</button>`
        );
      } else if (action === "execute-reset") {
        defaultStorage.reset(systemClock);
        closeModal();
        showToast("Demo data reset to initial state.", "success");
        renderAll();
      } else if (action === "run-self-tests") {
        runSelfTests();
      } else if (action === "open-guide") {
        openHowToUseGuide();
      }
    });

    // Member switcher
    document.getElementById("member-switcher").addEventListener("change", (e) => {
      const state = defaultStorage.load(systemClock);
      state.selectedMemberId = e.target.value;
      defaultStorage.save(state);
      renderAll();
    });

    // Filters
    ["filter-query", "filter-category", "filter-level", "filter-sort"].forEach((id) => {
      document.getElementById(id).addEventListener("input", () => {
        renderMarketplace(defaultStorage.load(systemClock));
      });
    });

    // Create Offer Form
    document.getElementById("create-offer-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-create-offer");
      btn.disabled = true;

      const title = document.getElementById("offer-title").value;
      const category = document.getElementById("offer-category").value;
      const level = document.getElementById("offer-level").value;
      const duration = document.getElementById("offer-duration").value;
      const cost = document.getElementById("offer-cost").value;
      const slotInputs = Array.from(document.querySelectorAll(".offer-slot-datetime")).map(
        (inp) => inp.value
      );

      const state = defaultStorage.load(systemClock);
      const res = createOffer({
        mentorId: state.selectedMemberId,
        title,
        category,
        level,
        duration,
        cost,
        slotTimes: slotInputs
      });

      const errBox = document.getElementById("offer-form-errors");
      if (res.ok) {
        errBox.hidden = true;
        errBox.innerHTML = "";
        e.target.reset();
        document.getElementById("offer-slots-inputs").innerHTML = "";
        addSlotInputRow();
        showToast(`Offer "${res.data.offer.title}" published!`, "success");
        renderAll();
      } else {
        errBox.hidden = false;
        errBox.innerHTML = `<strong>Please fix:</strong><ul><li>${escapeHtml(res.error)}</li></ul>`;
        showToast(res.error, "error");
      }
      btn.disabled = false;
    });

    // Escape closes modal
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeModal();
    });
  }

  // =========================================================================
  // 10. SELF-TESTS (Isolated in-memory store + fake clock)
  // =========================================================================
  function runSelfTests() {
    const results = [];
    const baseTime = 1700000000000;

    function makeTestEnv() {
      let fakeNow = baseTime;
      let memState = generateSeedState(() => fakeNow);
      const memStorage = {
        load: () => deepClone(memState),
        save: (s) => {
          memState = deepClone(s);
          return true;
        }
      };
      return {
        storage: memStorage,
        now: () => fakeNow,
        advanceMs: (ms) => {
          fakeNow += ms;
        },
        getState: () => memState
      };
    }

    function assertBalances(state) {
      for (const m of state.members) {
        const expected =
          STARTING_CREDITS +
          state.ledger.filter((e) => e.memberId === m.id).reduce((s, e) => s + e.amount, 0);
        if (getMemberBalance(state, m.id) !== expected) {
          throw new Error(`Balance invariant failed for ${m.id}`);
        }
      }
    }

    function test(name, fn) {
      try {
        fn();
        results.push({ name, pass: true });
      } catch (err) {
        results.push({ name, pass: false, reason: err.message });
      }
    }

    // 1. Book a 3-credit session with 10 credits: balance 7, booking entry exists
    test("1. Book 3-credit session with 10 credits", () => {
      const env = makeTestEnv();
      const res = bookSlot({ learnerId: "m3", offerId: "off-1", slotId: "off-1-s1" }, env.storage, env.now);
      if (!res.ok) throw new Error(res.error);
      const st = env.getState();
      assertBalances(st);
      if (getMemberBalance(st, "m3") !== 7) throw new Error("Expected balance 7");
      const entry = st.ledger.find((e) => e.bookingId === res.data.booking.id && e.type === "booking");
      if (!entry || entry.amount !== -3) throw new Error("Missing -3 booking entry");
    });

    // 2. Book a 5-credit session with 4 credits: blocked
    test("2. Book 5-credit session with 4 credits blocked", () => {
      const env = makeTestEnv();
      bookSlot({ learnerId: "m3", offerId: "off-1", slotId: "off-1-s1" }, env.storage, env.now);
      bookSlot({ learnerId: "m3", offerId: "off-1", slotId: "off-1-s2" }, env.storage, env.now);
      const res = bookSlot({ learnerId: "m3", offerId: "off-3", slotId: "off-3-s1" }, env.storage, env.now);
      if (res.ok) throw new Error("Should have been blocked for insufficient credits");
      assertBalances(env.getState());
    });

    // 3. Book your own offer: blocked
    test("3. Book own offer blocked", () => {
      const env = makeTestEnv();
      const res = bookSlot({ learnerId: "m1", offerId: "off-1", slotId: "off-1-s1" }, env.storage, env.now);
      if (res.ok) throw new Error("Should block booking own offer");
      assertBalances(env.getState());
    });

    // 4. Book a taken slot: blocked
    test("4. Book taken slot blocked", () => {
      const env = makeTestEnv();
      const res = bookSlot({ learnerId: "m4", offerId: "off-7", slotId: "off-7-s1" }, env.storage, env.now);
      if (res.ok) throw new Error("Should block taken slot");
      assertBalances(env.getState());
    });

    // 5. Three active bookings, then a fourth: blocked
    test("5. Max 3 active bookings enforced", () => {
      const env = makeTestEnv();
      bookSlot({ learnerId: "m3", offerId: "off-2", slotId: "off-2-s1" }, env.storage, env.now);
      bookSlot({ learnerId: "m3", offerId: "off-2", slotId: "off-2-s2" }, env.storage, env.now);
      bookSlot({ learnerId: "m3", offerId: "off-2", slotId: "off-2-s3" }, env.storage, env.now);
      const res = bookSlot({ learnerId: "m3", offerId: "off-1", slotId: "off-1-s3" }, env.storage, env.now);
      if (res.ok) throw new Error("4th active booking should be blocked");
      assertBalances(env.getState());
    });

    // 6. Overlapping blocked; back-to-back allowed
    test("6. Overlap blocked & back-to-back allowed", () => {
      const env = makeTestEnv();
      const r1 = bookSlot({ learnerId: "m5", offerId: "off-1", slotId: "off-1-s2" }, env.storage, env.now);
      if (!r1.ok) throw new Error(r1.error);
      const r2 = bookSlot({ learnerId: "m5", offerId: "off-4", slotId: "off-4-s1" }, env.storage, env.now);
      if (r2.ok) throw new Error("Overlapping session should be blocked");
      const r3 = bookSlot({ learnerId: "m5", offerId: "off-8", slotId: "off-8-s1" }, env.storage, env.now);
      if (!r3.ok) throw new Error("Back-to-back session should be allowed: " + r3.error);
      assertBalances(env.getState());
    });

    // 7. Cancel 5h before start (cost 3): refund 3, slot reopens
    test("7. Cancel 5h before start: full refund & slot reopens", () => {
      const env = makeTestEnv();
      const b = bookSlot({ learnerId: "m3", offerId: "off-1", slotId: "off-1-s2" }, env.storage, env.now);
      const c = cancelBooking({ bookingId: b.data.booking.id, actorId: "m3" }, env.storage, env.now);
      if (!c.ok || c.data.refundAmount !== 3) throw new Error("Expected full refund 3");
      if (getSlotStatus(env.getState(), env.getState().offers[0].slots[1], env.now()) !== "Free") {
        throw new Error("Slot should reopen");
      }
      assertBalances(env.getState());
    });

    // 8. Cancel 1h before start (cost 3 -> refund 1); cost 1 inside 2h -> refund 0
    test("8. Cancel <2h: floor(cost*0.5) and 0 for cost 1", () => {
      const env = makeTestEnv();
      const b1 = bookSlot({ learnerId: "m3", offerId: "off-1", slotId: "off-1-s1" }, env.storage, env.now);
      const c1 = cancelBooking({ bookingId: b1.data.booking.id, actorId: "m3" }, env.storage, env.now);
      if (!c1.ok || c1.data.refundAmount !== 1) throw new Error("Expected refund 1 for cost 3");

      const off = createOffer(
        {
          mentorId: "m2",
          title: "Quick Tip",
          category: "Programming",
          level: "Beginner",
          duration: 30,
          cost: 1,
          slotTimes: [env.now() + HOUR_MS]
        },
        env.storage,
        env.now
      );
      const b2 = bookSlot(
        { learnerId: "m3", offerId: off.data.offer.id, slotId: off.data.offer.slots[0].id },
        env.storage,
        env.now
      );
      const c2 = cancelBooking({ bookingId: b2.data.booking.id, actorId: "m3" }, env.storage, env.now);
      if (!c2.ok || c2.data.refundAmount !== 0) throw new Error("Expected refund 0 for cost 1 inside 2h");
      assertBalances(env.getState());
    });

    // 9. Cancel a Completed session: blocked
    test("9. Cancel Completed session blocked", () => {
      const env = makeTestEnv();
      const res = cancelBooking({ bookingId: "BK-SEED05", actorId: "m1" }, env.storage, env.now);
      if (res.ok) throw new Error("Completed session should not be cancellable");
      assertBalances(env.getState());
    });

    // 10. Complete before start blocked; Complete Cancelled blocked
    test("10. Complete before start & Cancelled blocked", () => {
      const env = makeTestEnv();
      const r1 = completeBooking({ bookingId: "BK-SEED01", actorId: "m3" }, env.storage, env.now);
      if (r1.ok) throw new Error("Cannot complete before start");
      cancelBooking({ bookingId: "BK-SEED01", actorId: "m1" }, env.storage, env.now);
      env.advanceMs(2 * DAY_MS);
      const r2 = completeBooking({ bookingId: "BK-SEED01", actorId: "m3" }, env.storage, env.now);
      if (r2.ok) throw new Error("Cannot complete cancelled session");
      assertBalances(env.getState());
    });

    // 11. Complete after start: mentor balance up, earning added; twice blocked
    test("11. Complete after start & idempotency", () => {
      const env = makeTestEnv();
      const before = getMemberBalance(env.getState(), "m2");
      const r1 = completeBooking({ bookingId: "BK-SEED03", actorId: "m2" }, env.storage, env.now);
      if (!r1.ok) throw new Error(r1.error);
      if (getMemberBalance(env.getState(), "m2") !== before + 3) throw new Error("Mentor balance did not increase");
      const r2 = completeBooking({ bookingId: "BK-SEED03", actorId: "m2" }, env.storage, env.now);
      if (r2.ok) throw new Error("Completing twice should be blocked");
      assertBalances(env.getState());
    });

    // 12. Rate twice blocked; outside 1-5 rejected; average updates
    test("12. Rating rules & average update", () => {
      const env = makeTestEnv();
      const bad = rateBooking({ bookingId: "BK-SEED05", actorId: "m1", rating: 6 }, env.storage, env.now);
      if (bad.ok) throw new Error("Rating 6 should be rejected");
      const ok = rateBooking({ bookingId: "BK-SEED05", actorId: "m1", rating: 3 }, env.storage, env.now);
      if (!ok.ok) throw new Error(ok.error);
      const twice = rateBooking({ bookingId: "BK-SEED05", actorId: "m1", rating: 4 }, env.storage, env.now);
      if (twice.ok) throw new Error("Rating twice should be blocked");
      const offer = getOfferById(env.getState(), "off-11");
      const stats = getOfferRatingStats(env.getState(), offer);
      if (stats.count !== 2 || stats.avg !== 4) throw new Error("Expected avg 4 from [5, 3]");
      assertBalances(env.getState());
    });

    // 13. Create offer validation
    test("13. CreateOffer rejects invalid inputs", () => {
      const env = makeTestEnv();
      const base = { mentorId: "m1", title: "Valid Title", category: "Programming", level: "Beginner", duration: 30, cost: 2, slotTimes: [env.now() + HOUR_MS] };
      if (createOffer({ ...base, slotTimes: [] }, env.storage, env.now).ok) throw new Error("No slot should fail");
      if (createOffer({ ...base, slotTimes: [env.now() - 1000] }, env.storage, env.now).ok) throw new Error("Past slot should fail");
      if (createOffer({ ...base, cost: 6 }, env.storage, env.now).ok) throw new Error("Cost 6 should fail");
      if (createOffer({ ...base, title: "Hi" }, env.storage, env.now).ok) throw new Error("Short title should fail");
      assertBalances(env.getState());
    });

    // 14. Save then reload from storage: state is identical
    test("14. Save then reload round-trip", () => {
      const env = makeTestEnv();
      bookSlot({ learnerId: "m3", offerId: "off-1", slotId: "off-1-s1" }, env.storage, env.now);
      const saved = JSON.stringify(env.getState());
      const reloaded = JSON.stringify(env.storage.load(env.now));
      if (saved !== reloaded) throw new Error("Reloaded state differs from saved state");
      assertBalances(env.getState());
    });

    const box = document.getElementById("self-test-results");
    box.hidden = false;
    const passed = results.filter((r) => r.pass).length;
    box.innerHTML = `
      <strong>Self-Test Results: ${passed}/${results.length} passed</strong>
      <ul>
        ${results
        .map((r) =>
          r.pass
            ? `<li class="test-pass">PASS: ${escapeHtml(r.name)}</li>`
            : `<li class="test-fail">FAIL: ${escapeHtml(r.name)} — ${escapeHtml(r.reason)}</li>`
        )
        .join("")}
      </ul>
    `;
  }

  let guideTimer = null;
  function openHowToUseGuide() {
    const steps = [
      {
        title: "1. Switch Demo Member",
        desc: "Use the Switch Member dropdown in the sidebar to test different students. Each member starts with 10 time credits."
      },
      {
        title: "2. Browse & Filter Marketplace",
        desc: "Search by skill or mentor, filter by category or level, and sort by rating or credit cost."
      },
      {
        title: "3. Book a Free Time Slot",
        desc: "Click View Slots on any offer, pick a Free slot, and confirm. Credits are deducted immediately (max 3 active, no overlaps)."
      },
      {
        title: "4. Cancel or Rate in My Sessions",
        desc: "Cancel >= 2h before start for a full refund, or < 2h for 50% floored. Rate Completed sessions 1–5 stars."
      },
      {
        title: "5. Teach & Earn in Mentor Desk",
        desc: "Create new offers with future slots, and click Mark Completed after a session starts to earn credits."
      }
    ];
    let idx = 0;
    let playing = true;

    const renderStep = () => {
      const s = steps[idx];
      const pct = ((idx + 1) / steps.length) * 100;
      const body = document.getElementById("modal-body");
      if (!body) return;
      body.innerHTML = `
        <div style="background:#000;border:1px solid #fb923c;border-radius:8px;padding:1.25rem;margin-bottom:0.75rem;">
          <div style="font-size:0.78rem;color:#fdba74;margin-bottom:0.35rem;">STEP ${idx + 1} OF ${steps.length}</div>
          <h4 style="margin:0 0 0.5rem;color:#fb923c;font-size:1.1rem;">${escapeHtml(s.title)}</h4>
          <p style="margin:0;color:#fff7ed;font-size:0.95rem;">${escapeHtml(s.desc)}</p>
          <div style="height:6px;background:#291509;border-radius:999px;margin-top:1rem;overflow:hidden;">
            <div style="height:100%;width:${pct}%;background:#fb923c;transition:width 0.3s ease;"></div>
          </div>
        </div>
        <div style="display:flex;gap:0.5rem;justify-content:center;">
          <button type="button" id="guide-prev" class="btn btn-secondary btn-sm">◀ Prev</button>
          <button type="button" id="guide-play" class="btn btn-primary btn-sm">${playing ? "⏸ Pause" : "▶ Play"}</button>
          <button type="button" id="guide-next" class="btn btn-secondary btn-sm">Next ▶</button>
        </div>
      `;
      document.getElementById("guide-prev").onclick = () => {
        idx = (idx - 1 + steps.length) % steps.length;
        renderStep();
      };
      document.getElementById("guide-next").onclick = () => {
        idx = (idx + 1) % steps.length;
        renderStep();
      };
      document.getElementById("guide-play").onclick = () => {
        playing = !playing;
        renderStep();
      };
    };

    openModal(
      "How to Use SkillSwap",
      "",
      `<button type="button" class="btn btn-secondary" data-action="close-modal">Close</button>`
    );
    renderStep();
    if (guideTimer) clearInterval(guideTimer);
    guideTimer = setInterval(() => {
      if (document.getElementById("modal-backdrop").hidden) {
        clearInterval(guideTimer);
        guideTimer = null;
        return;
      }
      if (playing) {
        idx = (idx + 1) % steps.length;
        renderStep();
      }
    }, 4000);
  }

  // =========================================================================
  // INIT
  // =========================================================================
  addSlotInputRow();
  initEventHandlers();
  renderAll();
})();
