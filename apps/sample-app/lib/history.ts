// Stand-in for a database table of chat history.
const history: { at: number; answerChars: number }[] = [];

export async function saveAnswer(answer: string) {
  history.push({ at: Date.now(), answerChars: answer.length });
  if (history.length > 500) history.shift();
}
