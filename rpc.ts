import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const

const item = {
  type: "object",
  properties: {
    id: { type: "string" },
    sessionID: { type: "string" },
    text: { type: "string" },
    done: { type: "boolean" },
    createdAt: { type: "number" },
    completedAt: { type: "number" },
  },
  required: ["id", "sessionID", "text", "done", "createdAt"],
  additionalProperties: false,
} as const

export const OrcTodos = Rpc.define({
  id: "orc-todos",
  methods: {
    list: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { items: { type: "array", items: item } },
        required: ["items"],
        additionalProperties: false,
      },
    },
    add: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, text: { type: "string" } },
        required: ["sessionID", "text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { item },
        required: ["item"],
        additionalProperties: false,
      },
    },
    remove: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, id: { type: "string" } },
        required: ["sessionID", "id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { removed: { type: "boolean" } },
        required: ["removed"],
        additionalProperties: false,
      },
    },
    checkOff: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, id: { type: "string" }, text: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, item },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    scores: {
      input: empty,
      output: {
        type: "object",
        properties: {
          rows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                model: { type: "string" },
                score: { type: "number" },
                best: { type: "number" },
                samples: { type: "number" },
                at: { type: "number" },
                sessionID: { type: "string" },
                loggedMs: { type: "number" },
                ratings: { type: "object", additionalProperties: { type: "number" } },
                summary: { type: "string" },
                reportAt: { type: "number" },
              },
              required: ["model", "score", "best", "samples", "at", "sessionID", "loggedMs", "ratings", "summary", "reportAt"],
              additionalProperties: false,
            },
          },
        },
        required: ["rows"],
        additionalProperties: false,
      },
    },
    recordScore: {
      input: {
        type: "object",
        properties: {
          model: { type: "string" },
          score: { type: "number" },
          sessionID: { type: "string" },
          loggedMs: { type: "number" },
          ratings: { type: "object", additionalProperties: { type: "number" } },
          summary: { type: "string" },
        },
        required: ["model", "score", "sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          updated: { type: "boolean" },
          previous: { type: "number" },
          score: { type: "number" },
          at: { type: "number" },
          rows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                model: { type: "string" },
                score: { type: "number" },
                best: { type: "number" },
                samples: { type: "number" },
                at: { type: "number" },
                sessionID: { type: "string" },
                loggedMs: { type: "number" },
                ratings: { type: "object", additionalProperties: { type: "number" } },
                summary: { type: "string" },
                reportAt: { type: "number" },
              },
              required: ["model", "score", "best", "samples", "at", "sessionID", "loggedMs", "ratings", "summary", "reportAt"],
              additionalProperties: false,
            },
          },
        },
        required: ["updated", "score", "at", "rows"],
        additionalProperties: false,
      },
    },
    resetScores: {
      input: empty,
      output: {
        type: "object",
        properties: {
          rows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                model: { type: "string" },
                score: { type: "number" },
                best: { type: "number" },
                samples: { type: "number" },
                at: { type: "number" },
                sessionID: { type: "string" },
                loggedMs: { type: "number" },
                ratings: { type: "object", additionalProperties: { type: "number" } },
                summary: { type: "string" },
                reportAt: { type: "number" },
              },
              required: ["model", "score", "best", "samples", "at", "sessionID", "loggedMs", "ratings", "summary", "reportAt"],
              additionalProperties: false,
            },
          },
        },
        required: ["rows"],
        additionalProperties: false,
      },
    },
    enabled: {
      input: empty,
      output: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
        additionalProperties: false,
      },
    },
    setEnabled: {
      input: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
        additionalProperties: false,
      },
    },
  },
  events: { changed: { schema: empty } },
})
