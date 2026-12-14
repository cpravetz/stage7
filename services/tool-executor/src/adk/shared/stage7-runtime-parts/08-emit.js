function emitSuccess(result) {
  const res = result || {};
  const output = {
    success: true,
    ...(res.data !== undefined ? { data: res.data } : {}),
    status: res.status || "ok",
    present: res.present || [],
    ...res,
  };
  if (
    output.error === null ||
    output.error === undefined ||
    output.error === ""
  ) {
    delete output.error;
  }
  console.log(JSON.stringify(output));
  return output;
}

function emitFailure(error, result) {
  const res = result || {};
  const message =
    typeof error === "string"
      ? error
      : (error && error.message) || String(error);
  const output = {
    success: false,
    data: res.data || null,
    status: res.status || "failed",
    error: message,
    present: res.present || [
      {
        id: "error-summary",
        title: "Error",
        kind: "text",
        body: message,
      },
    ],
    ...res,
  };
  console.log(JSON.stringify(output));
  return output;
}

function emitNotConnected(reason, details) {
  const why =
    reason === undefined
      ? "Required endpoint or configuration is missing"
      : reason;
  const extra = details === undefined ? "" : details;
  const output = {
    success: false,
    status: "not-connected",
    data: null,
    error: `Not connected: ${why}`,
    present: [
      {
        id: "not-connected",
        title: "Connection required",
        kind: "text",
        body: extra ? `${why}\n${extra}` : why,
      },
    ],
  };
  console.log(JSON.stringify(output));
  return output;
}

function emitAwaitInput(question, options) {
  // Checkpointed clarification (OD-35 D6): the additive result kind. The run
  // ends here — the executor persists a resumable checkpoint from this
  // envelope and pauses — rather than the sandbox blocking mid-execution,
  // which no one could answer. `inputField` names where the user's answer
  // lands when the run resumes.
  const opts = options || {};
  const inputField =
    typeof opts.inputField === "string" && opts.inputField.trim()
      ? opts.inputField.trim()
      : "userAnswer";
  const output = {
    success: false,
    status: "awaiting-input",
    data: null,
    error: "Run paused: awaiting user input before it can continue.",
    awaitingInput: {
      question: String(question === undefined ? "" : question),
      inputField,
    },
    present: [
      {
        id: "awaiting-input",
        title: "Your input is needed",
        kind: "text",
        body: String(question === undefined ? "" : question),
      },
    ],
  };
  console.log(JSON.stringify(output));
  return output;
}

function buildEmit() {
  return {
    success: emitSuccess,
    failure: emitFailure,
    notConnected: emitNotConnected,
    awaitInput: emitAwaitInput,
  };
}
