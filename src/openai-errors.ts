const OPENAI_ERROR_TYPE = 'invalid_request_error'

export type OpenAIErrorBody = {
  error: {
    message: string
    type: string
    param: string | null
    code: string | null
  }
}

export function openAIErrorResponse(status: number, message: string, options: { code?: string; param?: string } = {}) {
  const body: OpenAIErrorBody = {
    error: {
      message,
      type: OPENAI_ERROR_TYPE,
      param: options.param ?? null,
      code: options.code ?? null,
    },
  }

  return Response.json(body, { status })
}
