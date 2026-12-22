const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  applyBallToScore,
  calculateInningsScore,
  calculateOverAndBall,
  calculateRunRate,
  describeBallOutcome,
  formatOvers,
  normalizeDelivery,
} = require("../src/services/scoringService");
const { createOutcomeGenerator } = require("../src/services/simulatorService");

function makeBall(overrides, seq = 1, innings = 1) {
  const normalized = normalizeDelivery(overrides);
  return {
    innings,
    seq,
    ...normalized,
  };
}

test("cricket scoring engine unit tests", async (t) => {
  await t.test("dot ball increments legalBalls and keeps score 0", () => {
    const score = calculateInningsScore([makeBall({ runs: 0 }, 1)]);
    assert.equal(score.runs, 0);
    assert.equal(score.batRuns, 0);
    assert.equal(score.wickets, 0);
    assert.equal(score.legalBalls, 1);
    assert.equal(score.totalDeliveries, 1);
    assert.equal(score.over, "0.1");
    assert.equal(score.runRate, 0);
    assert.equal(score.extras.total, 0);
  });

  await t.test("single, four, and six add bat runs and legal deliveries", () => {
    const balls = [
      makeBall({ runs: 1 }, 1),
      makeBall({ runs: 4 }, 2),
      makeBall({ runs: 6 }, 3),
    ];
    const score = calculateInningsScore(balls);
    assert.equal(score.runs, 11);
    assert.equal(score.batRuns, 11);
    assert.equal(score.legalBalls, 3);
    assert.equal(score.over, "0.3");
    assert.equal(score.extras.total, 0);
    // 11 runs in 0.5 overs (3/6) = 22.00 run rate
    assert.equal(score.runRate, 22);
  });

  await t.test("wide adds extra run without incrementing legalBalls", () => {
    const balls = [
      makeBall({ runs: 0, extras: 1, extraType: "wide" }, 1),
      makeBall({ runs: 2 }, 2),
    ];
    const score = calculateInningsScore(balls);
    assert.equal(score.runs, 3);
    assert.equal(score.batRuns, 2);
    assert.equal(score.extras.total, 1);
    assert.equal(score.extras.wides, 1);
    assert.equal(score.legalBalls, 1);
    assert.equal(score.totalDeliveries, 2);
    assert.equal(score.over, "0.1");
    // 3 runs in 1 legal ball = 18.00
    assert.equal(score.runRate, 18);
  });

  await t.test("no-ball handles bat and extra runs separately without double-counting", () => {
    const balls = [
      makeBall({ runs: 0, extras: 1, extraType: "no-ball" }, 1),
      makeBall({ runs: 4, extras: 1, extraType: "no-ball" }, 2),
      makeBall({ runs: 1 }, 3),
    ];
    const score = calculateInningsScore(balls);
    assert.equal(score.runs, 7); // 1 + (4 + 1) + 1
    assert.equal(score.batRuns, 5); // 4 + 1
    assert.equal(score.extras.total, 2);
    assert.equal(score.extras.noBalls, 2);
    assert.equal(score.legalBalls, 1);
    assert.equal(score.totalDeliveries, 3);
    assert.equal(score.over, "0.1");
  });

  await t.test("wicket on legal delivery counts as one legal ball and increments wickets", () => {
    const balls = [
      makeBall({ runs: 0, wicket: true, wicketType: "bowled" }, 1),
      makeBall({ runs: 0, wicket: true, wicketType: "caught" }, 2),
    ];
    const score = calculateInningsScore(balls);
    assert.equal(score.wickets, 2);
    assert.equal(score.legalBalls, 2);
    assert.equal(score.over, "0.2");
    assert.equal(score.runs, 0);
  });

  await t.test("wicket on wide does not increment legalBalls", () => {
    const score = calculateInningsScore([
      makeBall(
        { runs: 0, extras: 1, extraType: "wide", wicket: true, wicketType: "stumped" },
        1,
      ),
    ]);
    assert.equal(score.wickets, 1);
    assert.equal(score.legalBalls, 0);
    assert.equal(score.over, "0.0");
    assert.equal(score.runs, 1);
    assert.equal(score.extras.wides, 1);
  });

  await t.test("six legal balls with interspersed wides/no-balls transition over cleanly", () => {
    const balls = [
      makeBall({ runs: 1 }, 1), // legal 1 -> 0.1
      makeBall({ runs: 0, extras: 1, extraType: "wide" }, 2), // illegal
      makeBall({ runs: 4 }, 3), // legal 2 -> 0.2
      makeBall({ runs: 1, extras: 1, extraType: "no-ball" }, 4), // illegal
      makeBall({ runs: 0 }, 5), // legal 3 -> 0.3
      makeBall({ runs: 2 }, 6), // legal 4 -> 0.4
      makeBall({ runs: 0, wicket: true, wicketType: "lbw" }, 7), // legal 5 -> 0.5
      makeBall({ runs: 0, extras: 2, extraType: "leg-bye" }, 8), // legal 6 -> 1.0
      makeBall({ runs: 6 }, 9), // legal 7 -> 1.1
    ];

    const score = calculateInningsScore(balls);
    assert.equal(score.totalDeliveries, 9);
    assert.equal(score.legalBalls, 7);
    assert.equal(score.completedOvers, 1);
    assert.equal(score.ballInOver, 1);
    assert.equal(score.over, "1.1");
    assert.equal(score.wickets, 1);
    // bat: 1 + 4 + 1 + 0 + 2 + 0 + 0 + 6 = 14
    // extras: 1 (wd) + 1 (nb) + 2 (lb) = 4
    // total: 18
    assert.equal(score.batRuns, 14);
    assert.equal(score.extras.total, 4);
    assert.equal(score.extras.wides, 1);
    assert.equal(score.extras.noBalls, 1);
    assert.equal(score.extras.legByes, 2);
    assert.equal(score.extras.byes, 0);
    assert.equal(score.runs, 18);
    assert.equal(score.runRate, calculateRunRate(18, 7));

    // Verify incremental applyBallToScore matches batch calculateInningsScore
    let incremental = null;
    for (const ball of balls) {
      incremental = applyBallToScore(incremental, ball);
    }
    assert.deepEqual(incremental, score);
  });

  await t.test("calculateOverAndBall and formatOvers reflect legal deliveries", () => {
    assert.deepEqual(calculateOverAndBall(0), { over: 0, ball: 1 });
    assert.deepEqual(calculateOverAndBall(5), { over: 0, ball: 6 });
    assert.deepEqual(calculateOverAndBall(6), { over: 1, ball: 1 });
    assert.equal(formatOvers(6), "1.0");
    assert.equal(formatOvers(7), "1.1");
    assert.equal(formatOvers(12), "2.0");
  });

  await t.test("normalizeDelivery rejects inconsistent extra inputs", () => {
    assert.throws(() =>
      normalizeDelivery({ runs: 0, extras: 0, extraType: "wide" }),
    );
    assert.throws(() =>
      normalizeDelivery({ runs: 0, extras: 1, extraType: "none" }),
    );
    assert.throws(() =>
      normalizeDelivery({ runs: -1, extras: 0, extraType: "none" }),
    );
    assert.throws(() =>
      normalizeDelivery({
        runs: 0,
        extras: 0,
        extraType: "none",
        wicket: true,
        wicketType: "invalid-type",
      }),
    );
  });

  await t.test("injectable outcome generator is deterministic", () => {
    const rolls = [0.1, 0.4, 0.75, 0.85, 0.9, 0.93, 0.9, 0.97, 0.2];
    let idx = 0;
    const generate = createOutcomeGenerator({
      random: () => rolls[idx++ % rolls.length],
    });

    assert.equal(generate().runs, 0);
    assert.equal(generate().runs, 1);
    assert.equal(generate().runs, 4);
    assert.equal(generate().runs, 6);
    assert.equal(generate().extraType, "wide");
    assert.deepEqual(generate(), {
      runs: 0,
      extras: 1,
      extraType: "no-ball",
      wicket: false,
    });
    const wicketBall = generate();
    assert.equal(wicketBall.wicket, true);
    assert.equal(wicketBall.wicketType, "caught");
    assert.match(describeBallOutcome(wicketBall), /WICKET/);
  });
});
