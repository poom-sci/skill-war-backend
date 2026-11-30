from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI(title="Skill War API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

PLAYERS = [
    {"id": 1, "name": "Alice", "skill": "Python", "score": 92},
    {"id": 2, "name": "Bob", "skill": "React", "score": 88},
    {"id": 3, "name": "Chai", "skill": "Go", "score": 85},
]

@app.get("/health")
def health():
    return {"status": "ok"}

@app.get("/api/players")
def players():
    return sorted(PLAYERS, key=lambda p: -p["score"])
