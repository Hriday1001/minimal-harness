import { OpenRouter } from "@openrouter/sdk";
import type {
    InputsUnion1,
    ResponsesRequestToolFunction,
} from "@openrouter/sdk/models";
import { exec } from "node:child_process";
import { promisify } from "node:util";

type Usage = {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
    cost: number | null;
};

const execAsync = promisify(exec);

const client = new OpenRouter({
    apiKey: `${process.env.OPENROUTER_API_KEY}`,
});

const MODEL = "deepseek/deepseek-v4.1-flash"

function addUsage(total: Usage, next: Partial<Usage> | undefined) {
    if (!next) return;
    total.inputTokens+= next.inputTokens ?? 0;
    total.outputTokens+= next.outputTokens ?? 0;
    total.totalTokens+= next.totalTokens ?? 0;
    total.cachedTokens+= next.cachedTokens ?? 0;
    total.reasoningTokens+= next.reasoningTokens ?? 0;
    total.cost!+= next.cost ?? 0;
}

async function getWeather(location: string, unit: string = "celsius") {
    const res = await fetch(
        `https://api.weatherapi.com/v1/current.json?key=${process.env.WEATHER_API_KEY}&q=${location}`,
    );
    const data = await res.json();
    // return (unit=='celsius' ? data?.current.temp_c : data?.current.temp_f);
    return data;
}

async function executeBash(command: string) {
    try {
        const { stdout, stderr } = await execAsync(command);
        if (stderr) {
            return stderr;
        }
        return stdout;
    } catch (error: any) {
        // console.error("Execution failed:", error);
        return `Command failed: ${error}`;
    }
}

const tools : ResponsesRequestToolFunction[] = [
    {
        type: "function",
        name: "get_current_weather",
        description: "Get the current weather for a given location",
        parameters: {
            type: "object",
            properties: {
                location: {
                    type: "string",
                    description: "City and state, e.g. San Francisco, CA",
                },
                unit: { type: "string", enum: ["celsius", "fahrenheit"] },
            },
            required: ["location"],
        },
    },
    {
        type: "function",
        name: "bash_exec",
        description: "Get access to local bash tool",
        parameters: {
            type: "object",
            properties: {
                command: {
                    type: "string",
                    description: "Command that needs to be executed",
                },
            },
            required: ["command"],
        },
    },
    {
        type: "function",
        name: "sub_agent",
        description: "Delegate a sub task to a sub agent",
        parameters: {
            type: "object",
            properties: {
                task: {
                    type: "string",
                    description: "Sub task that needs to be completed",
                },
            },
            required: ["task"],
        },
    },
];

const task = "How would you compare the 2 .ts files in this folder from each other";

async function handleToolCalls(toolCalls : any , outputItems : any , recursive_call : number){

    let result;
    const usage: Usage = {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        cost: 0
    };

    for (const toolCall of toolCalls) {
        if (toolCall.name == "get_current_weather") {
            const args = JSON.parse(toolCall.arguments);
            const resp = await getWeather(args.location, args.unit);
            result = resp;
        } else if (toolCall.name == "bash_exec") {
            const args = JSON.parse(toolCall.arguments);
            const resp = await executeBash(args.command);
            result = resp;
        } else if (toolCall.name == "sub_agent") {
            const args = JSON.parse(toolCall.arguments);
            const resp = await agent_loop(args.task, recursive_call + 1);
            result = resp.response;
            addUsage(usage, resp.usage)
        }
        outputItems.push({
            callId: toolCall.callId,
            output: JSON.stringify(result),
            type: "function_call_output",
        });
    }

    return { outputItems, usage };
}

async function agent_loop(task: string, recursive_call: number) {
    if (recursive_call > 4) {
        throw new Error("An agent can only call 4 sub agents at max");
    }

    let input: InputsUnion1[] = [
        {
            role: "user",
            content: task,
        },
    ];
    let finalResponse = "";

    const usage: Usage = {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        cost: 0
    };

    while (true) {
        const response = await client.responses.send({
            responsesRequest: {
                model: MODEL,
                tools,
                input,
                stream: true,
            },
        });

        if (!(response instanceof ReadableStream)) {
            throw new Error('Expected a streaming response');
        }

        const toolCalls = [];
        const outputItems = [];

        for await (const event of response) {
            if (event.type === 'response.failed') {
                throw new Error(event.response.error?.message ?? 'Response failed');
            }
            if (event.type === 'response.incomplete') {
                throw new Error(
                `Response incomplete: ${event.response.incompleteDetails?.reason ?? 'unknown reason'}`,
                );
            }

            if (event.type === 'response.output_text.delta') {
                finalResponse += event.delta;
                process.stdout.write(event.delta);
            }

            if (event.type === 'response.output_item.done') {
                outputItems.push(event.item);
                if (event.item.type === 'function_call') {
                    toolCalls.push(event.item);
                }
            }

            if (event.type === 'response.completed') {
                if(toolCalls.length == 0){
                    process.stdout.write('\n');
                }
                const u = event.response.usage;
                addUsage(usage, {
                    inputTokens: u?.inputTokens,
                    outputTokens: u?.outputTokens,
                    totalTokens: u?.totalTokens,
                    cachedTokens: u?.inputTokensDetails?.cachedTokens,
                    reasoningTokens: u?.outputTokensDetails?.reasoningTokens,
                    cost: u?.cost,
                });
            }
        }

        if (toolCalls.length > 0) {
            const { outputItems: streamInput, usage: toolUsage } = await handleToolCalls(toolCalls, outputItems , recursive_call);
            input = [...input , ...streamInput]
            addUsage(usage, toolUsage); 
        }
        else{
            break;
        }
    }
    return { response: finalResponse, usage };
}

const { response, usage } = await agent_loop(task, 0);
console.log('\n Final usage ');
console.log(usage);
