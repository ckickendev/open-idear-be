/**
 * Sprint 3 Phase 0C — WriterAgent Concurrency Safety Verification Suite
 *
 * Verifies that shared WriterAgent instances hold zero mutable per-execution
 * state (`currentOutlineHeadings` removed), preventing heading cross-contamination
 * across interleaved concurrent executions, failures, and cancellations.
 *
 * Run:
 *   node -r ts-node/register tests/sprint3Phase0WriterConcurrency.test.js
 */

const assert = require("assert");
const { WriterAgent } = require("../ai/agent/writer.agent");
const executionModule = require("../ai/execution");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error("    ", err && err.stack ? err.stack : err);
  }
}

function makePlan(title, headings) {
  return {
    title,
    slug: title.toLowerCase().replace(/\s+/g, "-"),
    keywords: ["test"],
    estimatedReadingTime: 5,
    outline: headings.map((h) => ({ level: 2, title: h, points: ["detail"] })),
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  console.log("=========================================================================");
  console.log("  SPRINT 3 PHASE 0C — WRITER AGENT CONCURRENCY SAFETY SUITE");
  console.log("=========================================================================");

  const originalExecute = executionModule.aiExecutionFacade.execute;

  try {
    await test("1. Shared WriterAgent instance contains zero mutable currentOutlineHeadings state", () => {
      const agent = new WriterAgent();
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(agent, "currentOutlineHeadings"),
        false,
        "WriterAgent must not store mutable currentOutlineHeadings on the instance"
      );
    });

    await test("2. Interleaved concurrent executions on shared WriterAgent validate strictly against their own outline headings", async () => {
      const sharedAgent = new WriterAgent();
      const planA = makePlan("Alpha Guide", ["Alpha Architecture", "Alpha Benchmarks"]);
      const planB = makePlan("Beta Guide", ["Beta Security", "Beta Deployment"]);

      executionModule.aiExecutionFacade.execute = async (params) => {
        const title = params.input.plan.title;
        if (title === "Alpha Guide") {
          // Resolve slower so Beta starts and completes while Alpha is still in flight
          await delay(40);
          return {
            success: true,
            data: { markdown: "# Alpha Guide\n## Alpha Architecture\nDetails\n## Alpha Benchmarks\nNumbers" },
            executionTimeMs: 40,
            estimatedCost: 0.001,
          };
        }
        await delay(5);
        return {
          success: true,
          data: { markdown: "# Beta Guide\n## Beta Security\nControls\n## Beta Deployment\nRollout" },
          executionTimeMs: 5,
          estimatedCost: 0.001,
        };
      };

      const [resA, resB] = await Promise.all([
        sharedAgent.execute({ plan: planA }, { userId: "user-a" }),
        sharedAgent.execute({ plan: planB }, { userId: "user-b" }),
      ]);

      assert.strictEqual(resA.success, true);
      assert.strictEqual(resB.success, true);
      assert.ok(resA.data.markdown.includes("Alpha Architecture"));
      assert.ok(resB.data.markdown.includes("Beta Security"));
    });

    await test("3. Concurrent execution returning wrong headings for its own outline fails without corrupting sibling execution", async () => {
      const sharedAgent = new WriterAgent();
      const planA = makePlan("Article A", ["Heading A1", "Heading A2"]);
      const planB = makePlan("Article B", ["Heading B1", "Heading B2"]);

      executionModule.aiExecutionFacade.execute = async (params) => {
        const title = params.input.plan.title;
        if (title === "Article A") {
          await delay(30);
          // Missing "Heading A2"
          return {
            success: true,
            data: { markdown: "# Article A\n## Heading A1\nOnly half written" },
            executionTimeMs: 30,
          };
        }
        await delay(10);
        return {
          success: true,
          data: { markdown: "# Article B\n## Heading B1\nPart 1\n## Heading B2\nPart 2" },
          executionTimeMs: 10,
        };
      };

      const [settledA, settledB] = await Promise.allSettled([
        sharedAgent.execute({ plan: planA }, { userId: "user-a" }),
        sharedAgent.execute({ plan: planB }, { userId: "user-b" }),
      ]);

      assert.strictEqual(settledA.status, "rejected");
      assert.match(settledA.reason.message, /Validation failed for WriterAgent/);
      assert.strictEqual(settledB.status, "fulfilled");
      assert.strictEqual(settledB.value.success, true);
    });

    await test("4. Cancellation (AbortSignal) in one concurrent execution does not affect another", async () => {
      const sharedAgent = new WriterAgent();
      const planA = makePlan("Cancel Me", ["Cancel Heading"]);
      const planB = makePlan("Keep Running", ["Healthy Heading"]);

      const controllerA = new AbortController();

      executionModule.aiExecutionFacade.execute = async (params) => {
        if (params.signal && params.signal.aborted) {
          throw new Error("Execution cancelled");
        }
        if (params.input.plan.title === "Cancel Me") {
          await delay(15);
          if (params.signal && params.signal.aborted) {
            throw new Error("Execution cancelled");
          }
          return { success: true, data: { markdown: "## Cancel Heading" }, executionTimeMs: 15 };
        }
        await delay(30);
        return { success: true, data: { markdown: "## Healthy Heading\nFull content" }, executionTimeMs: 30 };
      };

      const promiseA = sharedAgent.execute({ plan: planA }, { signal: controllerA.signal, userId: "user-a" });
      const promiseB = sharedAgent.execute({ plan: planB }, { userId: "user-b" });

      controllerA.abort();

      const [settledA, settledB] = await Promise.allSettled([promiseA, promiseB]);
      assert.strictEqual(settledA.status, "rejected");
      assert.match(settledA.reason.message, /cancelled/i);
      assert.strictEqual(settledB.status, "fulfilled");
      assert.strictEqual(settledB.value.success, true);
    });

    await test("5. Sequential execution preserves existing heading validation and output contract", async () => {
      const agent = new WriterAgent();
      const plan = makePlan("Sequential Plan", ["Intro Section", "Deep Dive"]);

      executionModule.aiExecutionFacade.execute = async () => ({
        success: true,
        data: { markdown: "# Sequential Plan\n## Intro Section\nHi\n## Deep Dive\nDetails" },
        tokenUsage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
        executionTimeMs: 12,
        estimatedCost: 0.0005,
      });

      const okRes = await agent.execute({ plan }, { userId: "user-seq" });
      assert.strictEqual(okRes.success, true);
      assert.strictEqual(okRes.tokenUsage.totalTokens, 30);

      executionModule.aiExecutionFacade.execute = async () => ({
        success: true,
        data: { markdown: "# Sequential Plan\n## Intro Section\nMissing second heading" },
        executionTimeMs: 8,
      });

      await assert.rejects(
        () => agent.execute({ plan }, { userId: "user-seq" }),
        /Validation failed for WriterAgent/
      );
    });
  } finally {
    executionModule.aiExecutionFacade.execute = originalExecute;
  }

  console.log("=========================================================================");
  console.log(`  SPRINT 3 PHASE 0C BACKEND SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
