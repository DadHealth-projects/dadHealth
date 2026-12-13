const BATCH_SIZE = 5;

export async function processNotificationBatches<T>(
  recipients: readonly T[],
  deliver: (recipient: T) => Promise<void>,
): Promise<void> {
  for (let offset = 0; offset < recipients.length; offset += BATCH_SIZE) {
    const batch = recipients.slice(offset, offset + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(async recipient => deliver(recipient)),
    );

    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}
