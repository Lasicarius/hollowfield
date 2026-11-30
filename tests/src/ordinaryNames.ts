/*
    Ordinary names and words in several languages and alphabets, for the name
    filter's check that nothing innocent is caught (src/nameFilterTest.ts). Written
    for this test; nothing here is taken from a published list.

    `ordinaryNameSet()` pairs every first name with every family name of the same
    language ("Ivan Petrov"), so names are also read across the space between
    them, and adds the single words.
*/

interface Language {
    readonly first: readonly string[]
    readonly family: readonly string[]
    readonly words: readonly string[]
}

export const languages: Readonly<Record<string, Language>> = {
    english: {
        first: ["Oliver", "Harry", "George", "Jack", "Charlie", "Amelia", "Olivia", "Emily", "Grace", "Nigel", "Niles", "Dick", "Spike", "Kyle", "Philip", "Phoebe", "Coby", "Jasper", "Paige", "Wendy"],
        family: ["Smith", "Jones", "Taylor", "Brown", "Cockburn", "Hancock", "Dickens", "Coombs", "Pickering", "Biggs", "Wiggins", "Higgins", "Riggs", "Spicer", "Tranter", "Jackman", "Pakeman", "Woodward", "Bean", "Kirk"],
        words: ["trigger", "digger", "bigger", "snigger", "niggle", "spicy", "spice", "raccoon", "cocoon", "tycoon", "Japan", "Pakistan", "tyranny", "beanie", "transit", "retardant", "nightingale", "knight", "therapist", "classic", "shiitake", "kicker", "chinwag", "cookbook", "ragtag", "whopper", "jackpot", "phantom", "physics", "nymph", "Gokart", "Spook", "Sniper", "Raptor"]
    },
    german: {
        first: ["Lukas", "Jonas", "Felix", "Maximilian", "Paul", "Leon", "Niklas", "Emma", "Mia", "Hannah", "Sophie", "Lea", "Jürgen", "Günther", "Käthe", "Uwe", "Dieter", "Gisela", "Heike", "Jörg"],
        family: ["Müller", "Schmidt", "Schneider", "Fischer", "Weber", "Meyer", "Wagner", "Becker", "Schulz", "Hoffmann", "Koch", "Richter", "Klein", "Wolf", "Schröder", "Neumann", "Schwarz", "Zimmermann", "Braun", "Krüger"],
        words: ["Fagott", "Spickzettel", "Kuckuck", "Kickboxen", "Japaner", "Pakete", "Wopper", "Schnecke", "Tranig"]
    },
    dutch: {
        first: ["Jaap", "Joost", "Sander", "Bram", "Sem", "Daan", "Lieke", "Anouk", "Femke", "Joris", "Pieter", "Maarten", "Nikki", "Sanne", "Wouter", "Koen", "Ruud", "Henk", "Gerrit", "Bas"],
        family: ["de Jong", "Jansen", "de Vries", "van Dijk", "Bakker", "Visser", "Smit", "Meijer", "de Boer", "Mulder", "Bos", "Vos", "Peters", "Hendriks", "Stam", "Dekker", "Kok", "Brouwer", "Spaan", "Koopman"],
        words: ["gezellig", "spijker", "koekje", "fiets", "stroopwafel", "kikker", "nikkel", "kakelen"]
    },
    swedish: {
        first: ["Lars", "Anders", "Johan", "Erik", "Karl", "Nils", "Sven", "Astrid", "Ingrid", "Sigrid", "Elsa", "Maja", "Freja", "Ebba", "Björn", "Göran", "Åsa", "Linnea", "Oskar", "Viggo"],
        family: ["Andersson", "Johansson", "Karlsson", "Nilsson", "Eriksson", "Larsson", "Olsson", "Persson", "Svensson", "Gustafsson", "Lindqvist", "Fagerlund", "Fagerström", "Lindgren", "Berg", "Nygård", "Snygg", "Lund", "Sjöberg", "Bergqvist"],
        words: ["snygg", "snyggare", "fika", "lagom", "smörgås", "kanelbulle", "nygammal", "fagning"]
    },
    danish: {
        first: ["Mads", "Rasmus", "Frederik", "Mikkel", "Søren", "Mette", "Freja", "Ida", "Kirsten", "Nikolaj", "Jens", "Bo", "Trine", "Line", "Anne", "Magnus", "Viggo", "Asger", "Signe", "Lærke"],
        family: ["Jensen", "Nielsen", "Hansen", "Pedersen", "Andersen", "Christensen", "Larsen", "Sørensen", "Rasmussen", "Jørgensen", "Petersen", "Madsen", "Kristensen", "Olsen", "Thomsen", "Poulsen", "Johansen", "Møller", "Mortensen", "Knudsen"],
        words: ["hygge", "smørrebrød", "nikke", "kage", "spisekort"]
    },
    french: {
        first: ["Jean", "Pierre", "Louis", "Lucas", "Hugo", "Gabriel", "Chloé", "Léa", "Manon", "Camille", "Inès", "Zoé", "Théo", "Raphaël", "Benoît", "Hélène", "Françoise", "Josiane", "Gaspard", "Noël"],
        family: ["Martin", "Bernard", "Dubois", "Thomas", "Robert", "Richard", "Petit", "Durand", "Leroy", "Moreau", "Simon", "Laurent", "Lefebvre", "Michel", "Garcia", "Faguet", "Fagot", "Roux", "Fournier", "Girard"],
        words: ["négligé", "niguedouille", "fagotin", "piquant", "japonais", "pâtisserie", "coquin", "chinchilla"]
    },
    italian: {
        first: ["Giuseppe", "Giovanni", "Antonio", "Mario", "Luigi", "Francesco", "Alessandro", "Giulia", "Chiara", "Francesca", "Sofia", "Aurora", "Federico", "Matteo", "Lorenzo", "Niccolò", "Ginevra", "Beatrice", "Pasquale", "Gennaro"],
        family: ["Rossi", "Russo", "Ferrari", "Esposito", "Bianchi", "Romano", "Colombo", "Ricci", "Marino", "Greco", "Faggin", "Faggio", "Faggiano", "Trani", "Bruno", "Gallo", "Conti", "De Luca", "Mancini", "Costa"],
        words: ["faggio", "spicchio", "nigerino", "Tranicola", "pacchetto", "gnocchi", "coniglio", "spaghetti"]
    },
    spanish: {
        first: ["José", "Juan", "Manuel", "Francisco", "Antonio", "Kike", "Javier", "Lucía", "María", "Paula", "Sofía", "Carmen", "Nieves", "Inés", "Íñigo", "Begoña", "Rocío", "Joaquín", "Agustín", "Pilar"],
        family: ["García", "Fernández", "González", "Rodríguez", "López", "Martínez", "Sánchez", "Pérez", "Gómez", "Martín", "Jiménez", "Ruiz", "Hernández", "Díaz", "Moreno", "Muñoz", "Álvarez", "Romero", "Alonso", "Gutiérrez"],
        words: ["niño", "niña", "pequeño", "chinchón", "japonés", "picante", "cojín", "coñac", "jamón", "paquete"]
    },
    portuguese: {
        first: ["João", "Pedro", "Tiago", "Rafael", "Gonçalo", "Beatriz", "Leonor", "Matilde", "Inês", "Mariana", "Duarte", "Simão", "Conceição", "Graça", "Fábio", "Vitória", "Caio", "Thiago", "Luana", "Iara"],
        family: ["Silva", "Santos", "Ferreira", "Pereira", "Oliveira", "Costa", "Rodrigues", "Martins", "Jesus", "Sousa", "Fernandes", "Gonçalves", "Gomes", "Lopes", "Marques", "Alves", "Almeida", "Ribeiro", "Pinto", "Carvalho"],
        words: ["saudade", "pão", "coração", "japonês", "paquistanês", "trânsito", "nigeriano"]
    },
    polish: {
        first: ["Jakub", "Kacper", "Szymon", "Filip", "Wojciech", "Zuzanna", "Julia", "Maja", "Zofia", "Hanna", "Łukasz", "Paweł", "Małgorzata", "Agnieszka", "Krzysztof", "Grzegorz", "Bożena", "Jadwiga", "Przemysław", "Ewa"],
        family: ["Nowak", "Kowalski", "Wiśniewski", "Wójcik", "Kowalczyk", "Kamiński", "Lewandowski", "Zieliński", "Szymański", "Woźniak", "Dąbrowski", "Kozłowski", "Jankowski", "Mazur", "Kwiatkowski", "Krawczyk", "Piotrowski", "Grabowski", "Nowakowski", "Pawłowski"],
        words: ["pierogi", "kiełbasa", "spichlerz", "kukułka", "pakiet", "japoński"]
    },
    czech: {
        first: ["Jiří", "Jan", "Petr", "Tomáš", "Lukáš", "Tereza", "Eliška", "Kateřina", "Anežka", "Vojtěch", "Ondřej", "Zdeněk", "Radek", "Božena", "Věra", "Jaroslav", "Miloš", "Šárka", "Libuše", "Dušan"],
        family: ["Novák", "Svoboda", "Novotný", "Dvořák", "Černý", "Procházka", "Kučera", "Veselý", "Horák", "Němec", "Pokorný", "Marek", "Pospíšil", "Hájek", "Král", "Jelínek", "Růžička", "Beneš", "Fiala", "Sedláček"],
        words: ["knedlík", "kočka", "pivo", "trnka"]
    },
    russian: {
        first: ["Иван", "Алексей", "Дмитрий", "Сергей", "Никита", "Николай", "Михаил", "Анна", "Мария", "Елена", "Наталья", "Ольга", "Татьяна", "Юлия", "Ксения", "Пётр", "Фёдор", "Нигина", "Нигяр", "Гульнара"],
        family: ["Иванов", "Смирнов", "Кузнецов", "Попов", "Васильев", "Петров", "Соколов", "Михайлов", "Новиков", "Фёдоров", "Морозов", "Волков", "Алексеев", "Лебедев", "Семёнов", "Егоров", "Павлов", "Козлов", "Степанов", "Никитин"],
        words: ["Фагот", "Пакистан", "Япония", "Нигерия", "Нигер", "вопрос", "спичка", "кукушка", "транспорт", "ретро", "кун", "гук", "чинить", "пакет", "нигилист", "фагоцит", "кайф", "джаз", "Джапаров"]
    },
    ukrainian: {
        first: ["Олександр", "Андрій", "Тарас", "Богдан", "Остап", "Ярослав", "Оксана", "Ірина", "Олена", "Галина", "Соломія", "Юрій", "Василь", "Мирослава", "Зоряна", "Святослав", "Їжак", "Євген", "Ґанна", "Яна"],
        family: ["Шевченко", "Коваленко", "Бондаренко", "Ткаченко", "Кравченко", "Олійник", "Шевчук", "Поліщук", "Бойко", "Ткачук", "Мельник", "Лисенко", "Руденко", "Савченко", "Петренко", "Клименко", "Марченко", "Гончаренко", "Кушнір", "Зінченко"],
        words: ["вареники", "ґудзик", "пакунок", "спів", "кукурудза"]
    },
    serbian: {
        first: ["Вук", "Ђорђе", "Јован", "Милош", "Никола", "Стефан", "Јелена", "Мила", "Ана", "Драгана", "Љубица", "Његош", "Ћирило", "Џевад", "Душан", "Бранко", "Зоран", "Слободан", "Весна", "Гордана"],
        family: ["Јовановић", "Петровић", "Николић", "Марковић", "Ђорђевић", "Стојановић", "Илић", "Станковић", "Павловић", "Милошевић", "Тодоровић", "Ђурић", "Лазић", "Кузмановић", "Пејић", "Вуковић", "Ћосић", "Шљивић", "Јокић", "Пекић"],
        words: ["ћевапи", "ђак", "љубав", "њива", "џеп"]
    },
    bulgarian: {
        first: ["Георги", "Иван", "Димитър", "Николай", "Христо", "Мария", "Йорданка", "Цветанка", "Стоянка", "Радка", "Петко", "Тодор", "Ангел", "Здравко", "Калина", "Деница", "Божидар", "Ивайло", "Стефка", "Мирослав"],
        family: ["Иванов", "Георгиев", "Димитров", "Петров", "Николов", "Христов", "Стоянов", "Тодоров", "Илиев", "Ангелов", "Атанасов", "Костов", "Маринов", "Колев", "Йорданов", "Попов", "Цветков", "Ганчев", "Пенчев", "Кирилов"],
        words: ["баница", "щастие", "ябълка", "кукла"]
    },
    greek: {
        first: ["Γιώργος", "Νίκος", "Κώστας", "Γιάννης", "Δημήτρης", "Μαρία", "Ελένη", "Κατερίνα", "Σοφία", "Αγγελική", "Παναγιώτης", "Χρήστος", "Βασίλης", "Θανάσης", "Φώτης", "Ευαγγελία", "Γεωργία", "Δέσποινα", "Ξανθή", "Ψυχή"],
        family: ["Παπαδόπουλος", "Νικολάου", "Γεωργίου", "Παπαδάκης", "Οικονόμου", "Αγγελόπουλος", "Βασιλείου", "Καραγιάννης", "Μαυρίδης", "Ιωάννου", "Χατζής", "Φωτίου", "Σπυρόπουλος", "Αθανασίου", "Μιχαηλίδης", "Πετρίδης", "Κωνσταντίνου", "Ζαφειρίου", "Θεοδώρου", "Λαμπράκης"],
        words: ["αγγελος", "εγγονός", "φαγητό", "κουκλα", "Ιαπωνία", "Νιγηρία", "σπίτι", "τράπεζα"]
    },
    turkish: {
        first: ["Mehmet", "Mustafa", "Ahmet", "Ali", "Hüseyin", "Hasan", "İbrahim", "Gökhan", "Gökay", "Çağlar", "Ayşe", "Fatma", "Emine", "Hatice", "Zeynep", "Elif", "Şükrü", "Özge", "Gülşen", "Nigar"],
        family: ["Yılmaz", "Kaya", "Demir", "Şahin", "Çelik", "Yıldız", "Yıldırım", "Öztürk", "Aydın", "Özdemir", "Arslan", "Doğan", "Kılıç", "Aslan", "Çetin", "Kara", "Koç", "Kurt", "Özkan", "Şimşek"],
        words: ["gökyüzü", "çiçek", "kuşkonmaz", "pakize", "japon", "nikah", "nikahlı"]
    },
    arabic: {
        first: ["Muhammad", "Ahmad", "Omar", "Ali", "Hassan", "Hussein", "Khalid", "Yusuf", "Fatima", "Aisha", "Maryam", "Zainab", "Layla", "Nour", "Hamza", "Bilal", "Tariq", "Samira", "Rania", "Nikkah"],
        family: ["Al-Sayed", "Haddad", "Khoury", "Nasser", "Saleh", "Mansour", "Hakim", "Farouk", "Rahman", "Aziz", "Karim", "Habib", "Jaber", "Qasim", "Sharif", "Abbas", "Darwish", "Ghanem", "Hijazi", "Shaker"],
        words: ["محمد", "فاطمة", "سلام", "نكاح", "باكستان", "اليابان", "نيجيريا"]
    },
    hebrew: {
        first: ["Noa", "Tamar", "Yael", "Avi", "Moshe", "Yossi", "Itai", "Shira", "נועה", "תמר", "יעל", "אבי", "משה", "יוסי", "איתי", "שירה", "Eitan", "Gal", "Omer", "Roni"],
        family: ["Cohen", "Levi", "Mizrahi", "Peretz", "Biton", "Dahan", "Avraham", "Friedman", "כהן", "לוי", "מזרחי", "פרץ", "ביטון", "דהן", "אברהם", "פרידמן", "Katz", "Azoulay", "Malka", "Shapiro"],
        words: ["שלום", "תודה", "ניגון", "Nigun", "chag"]
    },
    hindi: {
        first: ["Aarav", "Vivaan", "Aditya", "Arjun", "Rohan", "Priya", "Ananya", "Diya", "Kavya", "Ishita", "Snigdha", "Nikhil", "Nikita", "Pankaj", "Sanjay", "आरव", "प्रिया", "निखिल", "अनन्या", "रोहन"],
        family: ["Sharma", "Verma", "Gupta", "Singh", "Kumar", "Patel", "Reddy", "Nair", "Iyer", "Chopra", "Kapoor", "Mehta", "Joshi", "Pakhare", "Chinkar", "शर्मा", "वर्मा", "गुप्ता", "सिंह", "पटेल"],
        words: ["namaste", "chai", "pakora", "paneer", "nimki", "नमस्ते", "पकोड़ा"]
    },
    japanese: {
        first: ["Haruto", "Sota", "Yuto", "Kenji", "Hiroshi", "Takeshi", "Yui", "Aoi", "Sakura", "Hina", "Kun", "Nikko", "Shinji", "Jun", "Ryo", "はると", "ゆい", "さくら", "けんじ", "ひろし"],
        family: ["Sato", "Suzuki", "Takahashi", "Tanaka", "Watanabe", "Ito", "Yamamoto", "Nakamura", "Kobayashi", "Kato", "Yoshida", "Yamada", "Sasaki", "Yamaguchi", "Matsumoto", "佐藤", "鈴木", "高橋", "田中", "渡辺"],
        words: ["Nikkei", "Nikkatsu", "kawaii", "sensei", "senpai", "Pokemon", "ニッケル", "ニンジャ", "サクラ", "クッキー"]
    },
    chinese: {
        first: ["Wei", "Fang", "Jing", "Li", "Min", "Jun", "Jie", "Tao", "Ming", "Hui", "Xiaoming", "Zhihao", "Yuxuan", "Zixuan", "伟", "芳", "静", "敏", "军", "杰"],
        family: ["Wang", "Li", "Zhang", "Liu", "Chen", "Yang", "Huang", "Zhao", "Wu", "Zhou", "Xu", "Sun", "Ma", "Zhu", "Hu", "王", "李", "张", "刘", "陈"],
        words: ["nihao", "xiexie", "Chinkiang", "Ningbo", "Nanjing", "Beijing", "你好", "谢谢"]
    },
    korean: {
        first: ["Min-jun", "Seo-yeon", "Ji-hoon", "Ha-eun", "Do-yun", "Ji-woo", "Guk", "Jungkook", "Jin", "Suga", "민준", "서연", "지훈", "하은", "도윤", "지우", "Taeyang", "Hyuk", "Soo-ah", "Yoo-na"],
        family: ["Kim", "Lee", "Park", "Choi", "Jung", "Kang", "Cho", "Yoon", "Jang", "Lim", "Koon", "Han", "Oh", "Seo", "Shin", "김", "이", "박", "최", "정"],
        words: ["kimchi", "bibimbap", "hanguk", "gukbap", "Daeguk", "김치", "국밥"]
    },
    vietnamese: {
        first: ["Anh", "Minh", "Huy", "Khang", "Bảo", "Phúc", "Linh", "Ngọc", "Trang", "Thảo", "Nga", "Nghĩa", "Nguyệt", "Tuấn", "Dũng", "Hùng", "Quỳnh", "Phương", "Giang", "Việt"],
        family: ["Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Huỳnh", "Phan", "Vũ", "Võ", "Đặng", "Bùi", "Đỗ", "Hồ", "Ngô", "Dương", "Lý", "Trương", "Đinh", "Mai", "Tạ"],
        words: ["phở", "bánh mì", "nghỉ", "nguồn", "ngày"]
    },
    african: {
        first: ["Chidi", "Ngozi", "Chinwe", "Emeka", "Obinna", "Adaeze", "Kwame", "Kofi", "Ama", "Abena", "Thabo", "Sipho", "Nomvula", "Zanele", "Wanjiru", "Njeri", "Kamau", "Amara", "Chinonso", "Nkechi"],
        family: ["Okafor", "Okeke", "Nwosu", "Eze", "Adeyemi", "Mensah", "Boateng", "Asante", "Dlamini", "Nkosi", "Ndlovu", "Mwangi", "Otieno", "Kiplagat", "Diallo", "Traoré", "Keita", "Nkemelu", "Nkurunziza", "Niyonzima"],
        words: ["Nigeria", "Niger", "Ngong", "ubuntu", "jollof", "Kinshasa"]
    },
    finnish: {
        first: ["Mikko", "Jukka", "Antti", "Pekka", "Juha", "Aino", "Eveliina", "Helmi", "Kerttu", "Siiri", "Niko", "Ville", "Väinö", "Tuula", "Päivi", "Sanna", "Kaisa", "Lauri", "Olli", "Riikka"],
        family: ["Korhonen", "Virtanen", "Mäkinen", "Nieminen", "Mäkelä", "Hämäläinen", "Laine", "Heikkinen", "Koskinen", "Järvinen", "Lehtonen", "Lehtinen", "Saarinen", "Salminen", "Heinonen", "Niemi", "Heikkilä", "Kinnunen", "Salonen", "Turunen"],
        words: ["sauna", "sisu", "kiikku", "nakki", "pakkanen", "kukka"]
    }
};

/** Gamer-style names, as players often choose them */
export const gamerNames: readonly string[] = [
    "xXSniperXx", "NoScope420", "Pro_Gamer", "ShadowHunter", "DarkKnight", "Bigger_Boom", "TriggerHappy", "DiggerDan",
    "SpicyMeatball", "TycoonTom", "RaccoonRider", "CocoonKid", "PhantomX", "PhysicsNerd", "NymphQueen", "JackpotJoe",
    "KickerKai", "SpookyBoi", "LoverBoy", "HunterKiller", "DragonSlayer", "GokuFan", "NinjaGaiden", "SniperWolf",
    "PikachuLover", "NikkiPlays", "NikoBellic", "Phreak", "Qwerty", "Yoyo", "Kiko", "Kyky", "Spikey", "Coolio",
    "Goofy", "Gooey", "Wonky", "Pakora_Lover", "Japes", "Jape", "Jappy"
];

/** Every pairing of first and family names within each language, then the single words and gamer names. */
export function ordinaryNameSet(): string[] {
    const names: string[] = [];
    for (const { first, family, words } of Object.values(languages)) {
        for (const a of first) {
            for (const b of family) names.push(`${a} ${b}`);
        }
        names.push(...first, ...family, ...words);
    }
    names.push(...gamerNames);
    return [...new Set(names)];
}
