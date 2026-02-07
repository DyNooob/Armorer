from duckduckgo_search import DDGS

class SearchTool:
    """
    A simple wrapper around DuckDuckGo Search for the agent.
    """
    def __init__(self, max_results: int = 3):
        self.max_results = max_results

    def search(self, query: str) -> str:
        """
        Performs a search and returns a formatted string of results.
        """
        try:
            results = DDGS().text(query, max_results=self.max_results)
            if not results:
                return "No results found."
            
            formatted_results = []
            for r in results:
                formatted_results.append(f"Title: {r['title']}\nLink: {r['href']}\nSnippet: {r['body']}\n")
            
            return "\n---\n".join(formatted_results)
        except Exception as e:
            return f"Search failed: {e}"

    def __call__(self, query: str) -> str:
        return self.search(query)
