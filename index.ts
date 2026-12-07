import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

const MODEL = "deepseek/deepseek-v4.1-flash"

async function getWeather(location: string, unit: string = "celsius") {
    const res = await fetch(
        `https://api.weatherapi.com/v1/current.json?key=${process.env.WEATHER_API_KEY}&q=${location}`,
    );
    const data = await res.json();
    // return (unit=='celsius' ? data?.current.temp_c : data?.current.temp_f);
    return data;
}

async function executeBash(command: string) {
    console.log("\nBASH FIRED \n")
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

const tools = [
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

const task = "Spawn 2 subagents to get me the weather of Rohini & Faridabad";

async function handleToolCalls(toolCalls : any , outputItems : any , recursive_call : number){

    let result;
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
            result = resp;
        }
        outputItems.push({
            call_id: toolCall.call_id,
            output: JSON.stringify(result),
            type: "function_call_output",
        });
    }

    return outputItems;
}

async function agent_loop(task: string, recursive_call: number) {
    if (recursive_call > 4) {
        throw new Error("An agent can only call 4 sub agents at max");
    }

    let input: unknown[] = [
        {
            role: "user",
            content: task,
        },
    ];
    let finalResponse = "";

    while (true) {
        const response = await fetch("https://openrouter.ai/api/v1/responses", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: MODEL,
                tools,
                input,
                stream: true,
            }),
        });

        const reader = response.body?.getReader();
        if (!reader) {
            throw new Error("Response body is not readable");
        }
        const decoder = new TextDecoder();
        let buffer = "";
        const toolCalls = [];
        const outputItems = [];

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });

                while (true) {
                    const lineEnd = buffer.indexOf("\n");
                    if (lineEnd === -1) break;

                    const line = buffer.slice(0, lineEnd).trim();
                    buffer = buffer.slice(lineEnd + 1);

                    if (line.startsWith(":")) continue;

                    if (line.startsWith("data: ")) {
                        const data = line.slice(6);
                        if (data === "[DONE]") break;

                        try {
                            const event = JSON.parse(data);
                            if (event.type === "response.failed") {
                                throw new Error(
                                    event.response.error?.message ?? "Response failed",
                                );
                            }
                            if (event.type === "response.incomplete") {
                                throw new Error(
                                    `Response incomplete: ${event.response.incomplete_details?.reason ?? "unknown reason"}`,
                                );
                            }
                            if (event.type === "response.output_text.delta") {
                                finalResponse += event.delta;
                                console.log(event.delta);
                            }
                            if (event.type === 'response.output_item.done') {
                                outputItems.push(event.item);
                                if (event.item.type === 'function_call') {
                                    toolCalls.push(event.item);
                                }
                            }
                        } catch (error) {
                            if (error instanceof SyntaxError) continue;
                            throw error;
                        }
                    }
                }
            }
        } finally {
            reader.cancel();
        }

        if (toolCalls.length > 0) {
            const streamInput = await handleToolCalls(toolCalls, outputItems , recursive_call);
            input = [...input , ...streamInput]
        }
        else{
            break;
        }
    }
    return finalResponse;
}

agent_loop(task, 0);
