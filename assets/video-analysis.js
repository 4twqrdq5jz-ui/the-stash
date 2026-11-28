(() => {
  const MODEL_ID = "Xenova/clip-vit-base-patch32";
  let queue = Promise.resolve();

  async function analyze(grabber, categories, onProgress, cancelled){
    const task = queue.then(() => run(grabber, categories, onProgress, cancelled));
    queue = task.catch(() => {});
    return task;
  }

  async function run(grabber, categories, onProgress, cancelled){
    if (cancelled()) return { cancelled: true, categories: [] };
    onProgress({ stage: "model" });
    const T = await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/+esm");
    const id = MODEL_ID;
    let tokenizer, textModel, processor, visionModel;
    try {
      [tokenizer, textModel, processor, visionModel] = await Promise.all([
        T.AutoTokenizer.from_pretrained(id),
        T.CLIPTextModelWithProjection.from_pretrained(id, { dtype: "q8" }),
        T.AutoProcessor.from_pretrained(id),
        T.CLIPVisionModelWithProjection.from_pretrained(id, { dtype: "q8" })
      ]);
      if (cancelled()) return { cancelled: true, categories: [] };

      const categoryLabels = (categories || []).map(c => ({
        id: c.id,
        name: c.name,
        prompt: `A frame from an adult video featuring ${String(c.name || "").trim()}.`
      }));
      const allLabels = [
        ...categoryLabels,
        { name: "No category match", prompt: "An adult video frame that does not fit any of the available categories." }
      ];
      const tokens = tokenizer(allLabels.map(label => label.prompt), { padding: "max_length", truncation: true });
      const textEmbeds = (await textModel(tokens)).text_embeds.normalize().tolist();
      const categoryCount = categoryLabels.length;
      const duration = await grabber.duration();
      if (!Number.isFinite(duration) || duration <= 0) throw new Error("The video duration could not be read for analysis.");
      const count = Math.min(12, Math.max(4, Math.ceil(duration / 30)));
      const categoryTotals = new Array(categoryCount).fill(0), categoryWins = new Array(categoryCount).fill(0);
      let processedFrames = 0;

      for (let i = 0; i < count; i++){
        if (cancelled()) return { cancelled: true, categories: [] };
        const time = duration * (i + 0.5) / count;
        const frame = await grabber.grab(time);
        if (!frame) continue;
        processedFrames++;
        const image = await T.RawImage.fromBlob(frame.blob);
        const imageEmbeds = (await visionModel(await processor(image))).image_embeds.normalize().tolist()[0];
        const logits = textEmbeds.map(embedding => 100 * T.dot(imageEmbeds, embedding));
        const noMatchLogit = logits[categoryCount];
        let bestCategoryIndex = -1, bestCategoryLogit = noMatchLogit;
        for (let categoryIndex = 0; categoryIndex < categoryCount; categoryIndex++){
          const margin = (logits[categoryIndex] - noMatchLogit) / 10;
          categoryTotals[categoryIndex] += 1 / (1 + Math.exp(-margin));
          if (logits[categoryIndex] > bestCategoryLogit){
            bestCategoryIndex = categoryIndex;
            bestCategoryLogit = logits[categoryIndex];
          }
        }
        if (bestCategoryIndex >= 0) categoryWins[bestCategoryIndex]++;
        onProgress({ stage: "scan", current: i + 1, total: count });
      }

      const minVotes = Math.max(1, Math.ceil(processedFrames * 0.2));
      const suggestedCategories = categoryLabels.map((category, i) => ({
        id: category.id,
        score: categoryTotals[i] / Math.max(1, processedFrames),
        votes: categoryWins[i]
      })).filter(category => category.score >= 0.56 && category.votes >= minVotes)
        .sort((a, b) => b.score - a.score).map(category => category.id);
      return { categories: suggestedCategories };
    } finally {
      for (const model of [textModel, visionModel]){
        if (model && typeof model.dispose === "function") await model.dispose();
      }
    }
  }

  window.StashVideoAI = { analyze };
})();
