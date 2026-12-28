const OpenAIAgent = require("../src/openai-agent");

const agent = (rules) => new OpenAIAgent("key", jest.fn(), jest.fn(), "model", rules, null);

describe("review rules in the system prompt", () => {
    test("no rules: the prompt has no custom rules section", () => {
        expect(agent(null).getSystemPrompt()).not.toContain("custom review rules");
    });

    test("rules passed to the constructor are added", () => {
        expect(agent("RULES A").getSystemPrompt()).toContain("adhere to the following custom review rules:\nRULES A");
    });

    test("setReviewRulesContent replaces the rules, so each batch can have its own", () => {
        const reviewer = agent("RULES A");
        reviewer.setReviewRulesContent("RULES B");

        const prompt = reviewer.getSystemPrompt();
        expect(prompt).toContain("RULES B");
        expect(prompt).not.toContain("RULES A");
    });

    test("setting empty rules removes the section", () => {
        const reviewer = agent("RULES A");
        reviewer.setReviewRulesContent("");
        expect(reviewer.getSystemPrompt()).not.toContain("custom review rules");
    });
});

beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterAll(() => jest.restoreAllMocks());
